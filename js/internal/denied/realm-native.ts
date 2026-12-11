/**
 * internal:denied/realm-native — fail-closed process and sandbox Realm
 * bindings for untrusted Realms.
 *
 * The `denied-host` recipe remaps `internal:realm-native` to this module.
 * Process and sandbox Realm operations throw, while the child-Realm
 * authorization functions come from `internal:realm-authority` so scheduled
 * grandchildren still work under their creator's narrowed rules.
 *
 * @internal
 */
import { deniedPrimitive } from 'internal:io/denied';

export {
  authorizeRealm,
  getGrantStdioPolicy,
  importAsUser,
  mintEntryToken,
  releaseEntryToken,
  releaseRealmGrant,
} from 'internal:realm-authority';

const denied = deniedPrimitive('fino:realm', 'an untrusted Realm', 'internal:realm-native');

export const createSandboxContext = denied.createSandboxContext!;
export const stepSandboxContext = denied.stepSandboxContext!;
export const forceSandboxContext = denied.forceSandboxContext!;
export const getSandboxPortWakeReadFd = denied.getSandboxPortWakeReadFd!;
export const getSandboxCompletionFd = denied.getSandboxCompletionFd!;
export const sandboxPortSend = denied.sandboxPortSend!;
export const sandboxPortSendDirect = denied.sandboxPortSendDirect!;
export const sandboxPortRecv = denied.sandboxPortRecv!;
export const sandboxPortRecvDecoded = denied.sandboxPortRecvDecoded!;
export const createProcessContext = denied.createProcessContext!;
export const stepProcessContext = denied.stepProcessContext!;
export const getProcessCompletionFd = denied.getProcessCompletionFd!;
export const processPortSend = denied.processPortSend!;
export const processPortRecv = denied.processPortRecv!;
export const getProcessSocketFd = denied.getProcessSocketFd!;
export const killProcessContext = denied.killProcessContext!;
