import { assert, it } from "@effect/vitest";

import { languageOf } from "./jobLanguage.ts";

it("tells what the user writes in, not what they name or paste", () => {
  for (const [text, name] of [
    ["把 login page 的 button 改成蓝色", "Chinese"],
    ["ログインが遅いので調べてください", "Japanese"],
    ["로그인이 느려요, 확인해 주세요", "Korean"],
    ["Проверь, почему вход такой медленный", "Russian"],
    ["Please look at why the 登录 page is slow, and fix it", "English"],
    ["Bitte schau nach, warum die Anmeldung nicht schnell ist", "German"],
    ["Por favor mira por qué el inicio de sesión está lento", "Spanish"],
    ["Regarde pourquoi la connexion est lente pour les clients", "French"],
    ["Proszę sprawdź, dlaczego logowanie nie działa i się zawiesza", "Polish"],
    ["Por favor, veja isso quando você tiver tempo, não está bom", "Portuguese"],
    ["Snälla kolla när det är långsamt och laga det för mig", "Swedish"],
  ] as const) {
    assert.include(languageOf([text])?.name ?? "", name, text);
  }
  // What tells nothing is passed over for an earlier message.
  const before = "查一下登录为什么慢";
  for (const text of ["ok", "https://github.com/the/and/pull/1", "`the code is this`", "👍"]) {
    assert.include(languageOf([text, before])?.name ?? "", "Chinese", text);
  }
  assert.isNull(languageOf(["ok", "42"]));
});
