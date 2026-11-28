// The dashboard's look: one of three, chosen in Settings and kept in this
// browser. Until someone chooses, it follows the system: dark systems get the
// control room, light systems get the briefing.
//
// public/look-boot.js applies the same rule before the first paint. Keep the
// two in step.
import { useSyncExternalStore } from 'react';

export const LOOKS = [
    {
        id: 'control',
        name: 'Control room',
        note: 'Dark and dense. Many queues on one screen.',
        sample: '1 queue blocked',
    },
    {
        id: 'briefing',
        name: 'Briefing',
        note: 'Paper and ink. Says what is happening in words.',
        sample: 'One queue is stuck.',
    },
    {
        id: 'flow',
        name: 'Flow map',
        note: 'Every queue drawn as a pipe you can see into.',
        sample: 'emails-shard-3',
    },
];

const IDS = LOOKS.map((look) => look.id);
const STORAGE_KEY = 'appSettings';
const listeners = new Set();

function readSettings() {
    try {
        return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') || {};
    } catch {
        return {};
    }
}

/** The look someone picked in this browser, or null if they never did. */
export function storedLook() {
    const { look } = readSettings();
    return IDS.includes(look) ? look : null;
}

export function systemLook() {
    const light = typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: light)').matches;
    return light ? 'briefing' : 'control';
}

export function currentLook() {
    return storedLook() || systemLook();
}

export function applyLook(look = currentLook()) {
    document.documentElement.setAttribute('data-look', look);
}

export function setLook(look) {
    if (!IDS.includes(look)) return;
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...readSettings(), look }));
    applyLook(look);
    listeners.forEach((notify) => notify());
}

function subscribe(notify) {
    listeners.add(notify);
    // Follow the system while nobody has chosen, and other tabs when they do.
    const media = window.matchMedia?.('(prefers-color-scheme: light)');
    const onSystem = () => {
        if (!storedLook()) applyLook();
        notify();
    };
    const onStorage = (event) => {
        if (event.key !== STORAGE_KEY) return;
        applyLook();
        notify();
    };
    media?.addEventListener?.('change', onSystem);
    window.addEventListener('storage', onStorage);
    return () => {
        listeners.delete(notify);
        media?.removeEventListener?.('change', onSystem);
        window.removeEventListener('storage', onStorage);
    };
}

/** The look in use right now. Re-renders when it changes. */
export function useLook() {
    return useSyncExternalStore(subscribe, currentLook, () => 'control');
}
