import * as NodeOS from "node:os";

import type { ChatBotEnvelope, ProjectId } from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import type { ChatBotTopic } from "./ChatBotTopicStore.ts";
import { parseTopicTriageAnswer, topicTriagePrompt } from "./chatBotTopicPrompt.ts";

// fwai: sorts a group request with no reply relation into its bot's open topics, with the model
// that titles threads (`textGenerationModelSelection`). It has no tools and enters no thread; a
// failure, a timeout or an answer it cannot read opens a new topic.

/** Short: a bot's requests are placed one at a time, so a slow answer holds back the next ones. */
const TRIAGE_TIMEOUT = "15 seconds";

/** What the model is told the reply's one text field holds, whatever the provider asks for. */
const ANSWER_FIELD_NOTE =
  "If you are asked for a JSON object, its only text field holds this answer and nothing else.";

export class ChatBotTopicTriage extends Context.Service<
  ChatBotTopicTriage,
  {
    /** The open topic the request continues, or null for a new one. */
    readonly choose: (input: {
      readonly envelope: ChatBotEnvelope;
      readonly topics: ReadonlyArray<ChatBotTopic>;
      readonly projectId: ProjectId | null;
    }) => Effect.Effect<ChatBotTopic | null>;
  }
>()("t3/chatBot/ChatBotTopicTriage") {}

export const layer = Layer.effect(
  ChatBotTopicTriage,
  Effect.gen(function* () {
    const textGeneration = yield* TextGeneration.TextGeneration;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    return ChatBotTopicTriage.of({
      choose: Effect.fn("ChatBotTopicTriage.choose")(
        function* ({ envelope, topics, projectId }) {
          if (topics.length === 0) return null;
          const settings = resolveProjectSettings(
            yield* serverSettings.getSettings,
            projectId,
          ).settings;
          const answer = yield* textGeneration
            .generateTranscriptionPostProcessing({
              cwd: NodeOS.tmpdir(),
              prompt: `${topicTriagePrompt(envelope, topics)}\n\n${ANSWER_FIELD_NOTE}`,
              modelSelection: settings.textGenerationModelSelection,
            })
            .pipe(Effect.timeout(TRIAGE_TIMEOUT));
          return parseTopicTriageAnswer(answer.transcription, topics);
        },
        (effect, { envelope }) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Group request opens a new topic: triage failed", {
                deliveryId: envelope.deliveryId,
                cause,
              }).pipe(Effect.as(null)),
            ),
          ),
      ),
    });
  }),
);
