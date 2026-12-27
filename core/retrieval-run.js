import { getCurrentChatId } from '../../../../../script.js';
import { getContext } from '../../../../extensions.js';
import { API_TIMEOUT_MS } from './constants.js';

/**
 * Own one generation stage. Abort network work when superseded and release
 * generation even if an embedding provider does not implement cancellation.
 * Call current() before committing any state after an await.
 */
export function retrievalRun(label) {
    let active;
    const cancel = () => active?.abort();
    async function run(work) {
        cancel();
        const controller = active = new AbortController();
        const { signal } = controller;
        const id = getCurrentChatId();
        const { chat, chatMetadata } = getContext();
        const current = () => {
            const ctx = getContext();
            return !signal.aborted && active === controller && id === getCurrentChatId()
                && chat === ctx.chat && chatMetadata === ctx.chatMetadata;
        };
        const cancelled = new Promise(resolve => signal.addEventListener('abort', () => resolve(false), { once: true }));
        const timer = setTimeout(() => {
            console.warn(`VectHare: ${label} timed out. Continuing generation without it.`);
            controller.abort();
        }, API_TIMEOUT_MS);
        try {
            return await Promise.race([cancelled, work(signal, current).then(current)]);
        } finally {
            clearTimeout(timer);
            if (active === controller) active = null;
        }
    }
    return { cancel, run };
}
