import base from "./playwright.profile.config";
export default { ...base, testMatch: "**/bench.ts", timeout: 60 * 60_000, use: { ...base.use, launchOptions: { executablePath: "/opt/pw-browsers/chromium", args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"] } } };
