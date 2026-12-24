import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";

/** Served from apps/web/public, so the hosted web app carries it. */
export const PRIVACY_POLICY_URL: string | null = `${DEFAULT_HOSTED_APP_URL}/privacy-policy`;
export const TERMS_OF_SERVICE_URL = `${DEFAULT_HOSTED_APP_URL}/terms-of-service`; // fwai: sign-up consent
