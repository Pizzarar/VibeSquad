// idea-3469 M1 fixture: concurrent tests (suite concurrency) and many files in parallel are not drops.
import test, { describe, it } from "node:test";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
describe("par", { concurrency: 4 }, () => { for (let i = 0; i < 6; i++) it(`p${i}`, async () => { await wait(20 + i * 5); }); });
test("conc", { concurrency: true }, async (t) => { await Promise.all([1, 2, 3].map((n) => t.test(`c${n}`, async () => { await wait(10 * n); }))); });
