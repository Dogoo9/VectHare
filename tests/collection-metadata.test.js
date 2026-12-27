/**
 * Tests for collection metadata activation policies.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../core/../../../../extensions.js', () => ({
    extension_settings: {},
}));

vi.mock('../core/../../../../../script.js', () => ({
    saveSettingsDebounced: vi.fn(),
}));

import { extension_settings } from '../core/../../../../extensions.js';
import {
    setCollectionMeta,
    setCollectionLock,
    setCollectionCharacterLock,
    removeCollectionCharacterLock,
    isCollectionLockedToCharacter,
    shouldCollectionActivate,
    addCollectionToChatPolicy,
    setChatCollectionPolicy,
    getChatCollectionPolicy,
    applyChatCollectionPolicy,
    filterActiveCollections,
    getCollectionMeta,
    setCollectionAutoSync,
} from '../core/collection-metadata.js';

describe('collection metadata activation policies', () => {
    beforeEach(() => {
        extension_settings.vecthare = { collections: {}, chatCollectionPolicies: {} };
    });

    it('respects numeric zero as the first character ID for strict locks', async () => {
        setCollectionMeta('book', { enabled: true, alwaysActive: true, lockMode: 'exclusive' });
        setCollectionCharacterLock('book', 0);
        expect(isCollectionLockedToCharacter('book', '0')).toBe(true);
        expect(await shouldCollectionActivate('book', { currentCharacterId: 0 })).toBe(true);
        expect(await shouldCollectionActivate('book', { currentCharacterId: 1 })).toBe(false);
        removeCollectionCharacterLock('book', 0);
        expect(isCollectionLockedToCharacter('book', 0)).toBe(false);
    });

    it('should block exclusive chat-locked collections outside their locked chat', async () => {
        setCollectionMeta('lorebook_alpha', {
            enabled: true,
            alwaysActive: true,
            lockMode: 'exclusive',
        });
        setCollectionLock('lorebook_alpha', 'chat-2');

        await expect(shouldCollectionActivate('lorebook_alpha', {
            currentChatId: 'chat-1',
            collectionDecisions: [],
        })).resolves.toBe(false);

        await expect(shouldCollectionActivate('lorebook_alpha', {
            currentChatId: 'chat-2',
            collectionDecisions: [],
        })).resolves.toBe(true);
    });

    it('should force collections selected for the current chat without triggers', async () => {
        setCollectionMeta('lorebook_forced', {
            enabled: true,
            triggers: [],
            conditions: { enabled: false, rules: [] },
        });
        addCollectionToChatPolicy('chat-2', 'lorebook_forced');

        await expect(shouldCollectionActivate('lorebook_forced', {
            currentChatId: 'chat-2',
            collectionDecisions: [],
        })).resolves.toBe(true);
    });

    it('should keep disabled collections blocked even when selected for the chat', async () => {
        setCollectionMeta('lorebook_disabled_forced', { enabled: false });
        addCollectionToChatPolicy('chat-2', 'lorebook_disabled_forced');

        await expect(shouldCollectionActivate('lorebook_disabled_forced', {
            currentChatId: 'chat-2',
            collectionDecisions: [],
        })).resolves.toBe(false);
    });

    it('should apply only-selected chat policy to lorebook collections without removing non-lorebooks', () => {
        setChatCollectionPolicy('chat-2', {
            mode: 'only_selected',
            selectedCollections: ['lorebook_keep'],
        });

        const result = applyChatCollectionPolicy(
            ['lorebook_keep', 'lorebook_drop', 'vecthare_chat_current'],
            'chat-2',
            { lorebooksOnly: true }
        );

        expect(result).toEqual(['lorebook_keep', 'vecthare_chat_current']);
        expect(getChatCollectionPolicy('chat-2').mode).toBe('only_selected');
    });

    it('should suppress peer lorebooks when an exclusive lorebook is active', async () => {
        setCollectionMeta('lorebook_exclusive', {
            enabled: true,
            alwaysActive: true,
            exclusiveWhenActive: true,
            exclusiveScope: 'lorebook',
        });
        setCollectionMeta('lorebook_other', {
            enabled: true,
            alwaysActive: true,
        });
        setCollectionMeta('document_other', {
            enabled: true,
            alwaysActive: true,
        });

        const active = await filterActiveCollections(
            ['lorebook_exclusive', 'lorebook_other', 'document_other'],
            { currentChatId: 'chat-2', collectionDecisions: [] }
        );

        expect(active).toEqual(['lorebook_exclusive', 'document_other']);
    });
});

describe('chat collection auto-sync state', () => {
    beforeEach(() => {
        extension_settings.vecthare = { collections: {}, chatCollectionPolicies: {} };
    });

    it('enables retrieval when auto-sync is enabled', () => {
        setCollectionMeta('vecthare_chat_test', { enabled: false });

        setCollectionAutoSync('vecthare_chat_test', true);

        expect(getCollectionMeta('vecthare_chat_test')).toMatchObject({
            autoSync: true,
            enabled: true,
        });
    });

    it('does not disable retrieval when auto-sync is turned off', () => {
        setCollectionMeta('vecthare_chat_test', { enabled: true, autoSync: true });

        setCollectionAutoSync('vecthare_chat_test', false);

        expect(getCollectionMeta('vecthare_chat_test')).toMatchObject({
            autoSync: false,
            enabled: true,
        });
    });
});

describe('collection trigger plain-text matching', () => {
    beforeEach(() => {
        extension_settings.vecthare = { collections: {}, chatCollectionPolicies: {} };
    });

    it('uses word matching by default', async () => {
        setCollectionMeta('word-trigger', { enabled: true, triggers: ['art'] });
        await expect(shouldCollectionActivate('word-trigger', { recentMessages: ['party'] })).resolves.toBe(false);
        await expect(shouldCollectionActivate('word-trigger', { recentMessages: ['Art!'] })).resolves.toBe(true);
    });

    it('supports legacy substring mode and explicit regex triggers', async () => {
        setCollectionMeta('substring-trigger', {
            enabled: true,
            triggers: ['art'],
            triggerPlainMatchMode: 'substring',
        });
        setCollectionMeta('regex-trigger', { enabled: true, triggers: ['/PART(Y|IES)/i'] });

        await expect(shouldCollectionActivate('substring-trigger', { recentMessages: ['party'] })).resolves.toBe(true);
        await expect(shouldCollectionActivate('regex-trigger', { recentMessages: ['parties'] })).resolves.toBe(true);
    });
});
