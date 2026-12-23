import { AnalyticsExtensions } from "posthog-js/dist/extension-bundles";
import posthog from "posthog-js/dist/module.slim.no-external";

const base64url = (s: string) => btoa(s).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

posthog.init("phc_Bt2z4cd7ELEP3h8LBmuJoxEfedzgbVZHD6xX5AwQLGMF", {
  api_host: location.origin,
  ui_host: "https://eu.posthog.com",
  defaults: "2026-05-30",
  extensionClasses: AnalyticsExtensions,
  disable_external_dependency_loading: true,
  disable_session_recording: true,
  disable_surveys: true,
  advanced_disable_flags: true,
  // Ad blockers match PostHog's paths, so send them encoded. proxy/ decodes them.
  rewriteRequestPath: (url) => new URL(`/grain/${base64url(url.pathname + url.search)}`, url.origin),
});
