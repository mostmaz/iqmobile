// Push in the browser: there is none. Notifications are sent to phones through
// Expo, so the web build registers nothing and Settings says where they go.
// Same exports as push.ts, so no screen has to know which build it is in.
import type { AdminPushKind } from './pushKinds';
export { KIND_LABEL, type AdminPushKind } from './pushKinds';

export const PUSH_SUPPORTED = false;

export async function getPushToken(): Promise<string | null> { return null; }
export function lastPushError(): string | null { return null; }
export async function registerDevice(): Promise<AdminPushKind[]> { return []; }
export async function unregisterDevice(): Promise<void> {}
export async function setMutedKinds(muted: AdminPushKind[]): Promise<AdminPushKind[]> { return muted; }
export function onPushTap(_cb: (kind?: string) => void): () => void { return () => {}; }
export function onPushReceived(_cb: () => void): () => void { return () => {}; }
