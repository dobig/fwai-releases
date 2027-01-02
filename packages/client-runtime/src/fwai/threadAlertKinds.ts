/**
 * Which thread alerts a device raises, shared by web, desktop and mobile. Only when needed keeps
 * finished turns quiet; approvals, questions and failures still alert. Unset reads as off.
 */
export function resolveThreadAlertKinds(onlyWhenNeeded: boolean | undefined) {
  return {
    notifyOnApproval: true,
    notifyOnInput: true,
    notifyOnCompletion: onlyWhenNeeded !== true,
    notifyOnFailure: true,
  };
}
