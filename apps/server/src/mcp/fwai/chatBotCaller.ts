// fwai: a group chat's view of the calling run. `callerRun.ts` reads it with the collaborator
// ceiling, from the runs the request's credential and conversation reached (R87).
export {
  callerLookup,
  callerRunFields,
  isGroupChatCaller,
  type CallerLookup,
  type FwaiCallerRun,
  type GroupChatThread,
} from "./callerRun.ts";
