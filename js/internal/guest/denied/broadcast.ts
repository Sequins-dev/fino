/**
 * internal:guest/denied/broadcast — fail-closed `internal:broadcast` for
 * untrusted Realms.
 *
 * The `denied-host` recipe remaps `internal:broadcast` to this module so
 * `BroadcastChannel` cannot exchange messages with the host or sibling Realms.
 *
 * @internal
 */
import { deniedPrimitive } from 'internal:io/denied';

const denied = deniedPrimitive('fino:realm', 'an untrusted Realm', 'internal:broadcast');

export const subscribe = denied.subscribe!;
export const publish = denied.publish!;
export const receive = denied.receive!;
export const unsubscribe = denied.unsubscribe!;
export const wakeSubscriber = denied.wakeSubscriber!;
