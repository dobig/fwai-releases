import { expect, it } from "vite-plus/test";

import { fwaiBuildInfo } from "./fwaiBuildInfo";

const update = { extra: { expoClient: {}, fwai: { commit: "0123456789abcdef0123" } } };
const embedded = { fwai: { commit: "fedcba9876543210" }, appVariant: "dev" };

it("shows the running update's commit, or the build's on the built-in bundle", () => {
  expect(
    fwaiBuildInfo({
      appVariant: "dev",
      isEmbeddedLaunch: false,
      manifest: update,
      embeddedExtra: {},
    }),
  ).toEqual({ environment: "dev", commit: "0123456789" });
  expect(
    fwaiBuildInfo({
      appVariant: "preview",
      isEmbeddedLaunch: true,
      manifest: {},
      embeddedExtra: embedded,
    }),
  ).toEqual({ environment: "staging", commit: "fedcba9876" });
  // An update published before commits were recorded still shows the environment.
  expect(
    fwaiBuildInfo({
      appVariant: "dev",
      isEmbeddedLaunch: false,
      manifest: { extra: {} },
      embeddedExtra: embedded,
    }),
  ).toEqual({ environment: "dev", commit: null });
});

it("shows nothing in production and the local dev client", () => {
  for (const appVariant of ["production", "development", undefined]) {
    expect(
      fwaiBuildInfo({ appVariant, isEmbeddedLaunch: false, manifest: update, embeddedExtra: {} }),
    ).toBeNull();
  }
});
