// node shot.mjs <url> <text> <file.png>
import { chromium } from "playwright";

const [url, text, file] = process.argv.slice(2);
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
await page.goto(url);
await page.getByText(text).waitFor({ timeout: 30_000 });
await page.locator("svg .recharts-bar-rectangle").first().waitFor({ timeout: 30_000 });
// Typing only filters once the page's JavaScript runs.
await page.getByPlaceholder("Search customers").fill("ada");
await page.waitForFunction(() => [...document.querySelectorAll("tbody td:first-child")].every((c) => c.textContent === "ada"));
await page.screenshot({ path: file, fullPage: true });
await browser.close();
