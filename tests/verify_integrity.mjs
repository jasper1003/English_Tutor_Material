#!/usr/bin/env node
/**
 * Zero-dependency production integrity & regression suite for English_Tutor_Material.
 * Runs locally and in GitHub Actions CI before any live GitHub Pages deployment.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

// Shim minimal browser globals so ESM modules that read location/navigator/localStorage safely load in Node
if (typeof globalThis.window === "undefined") {
  globalThis.window = { location: { origin: "https://example.invalid", search: "", href: "https://example.invalid/" } };
}
if (typeof globalThis.document === "undefined") {
  globalThis.document = {
    documentElement: { lang: "zh-Hant" },
    querySelectorAll: () => [],
    getElementById: () => null
  };
}
if (typeof globalThis.localStorage === "undefined") {
  const mem = new Map();
  globalThis.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k)
  };
}

// 1. JS syntax verification across every script + Service Worker
const jsFiles = fs.readdirSync(ROOT_DIR)
  .filter((name) => name.endsWith(".js"))
  .sort();
assert.ok(jsFiles.length >= 10, `Expected >= 10 JS modules in root, got ${jsFiles.length}`);
for (const file of jsFiles) {
  execFileSync(process.execPath, ["--check", path.join(ROOT_DIR, file)], { stdio: "pipe" });
}
console.log(`[PASS] Syntax verified for ${jsFiles.length} JS modules & sw.js`);

// 2. Cache-buster version alignment check (sw.js <-> index.html <-> ielts-exam.js)
const indexHtml = fs.readFileSync(path.join(ROOT_DIR, "index.html"), "utf8");
const swSrc = fs.readFileSync(path.join(ROOT_DIR, "sw.js"), "utf8");
const ieltsSrc = fs.readFileSync(path.join(ROOT_DIR, "ielts-exam.js"), "utf8");
const swVerMatch = swSrc.match(/const CACHE_VERSION = "([^"]+)";/);
assert.ok(swVerMatch, "sw.js must define CACHE_VERSION");
const activeVersion = swVerMatch[1];
assert.ok(indexHtml.includes(`./styles.css?v=${activeVersion}`), `index.html styles.css must match version ${activeVersion}`);
assert.ok(indexHtml.includes(`./app-main.js?v=${activeVersion}`), `index.html app-main.js must match version ${activeVersion}`);
assert.ok(ieltsSrc.includes(`const IELTS_DATA_VERSION = "${activeVersion}";`), `ielts-exam.js must match version ${activeVersion}`);
assert.ok(indexHtml.includes('rel="preconnect"'), "index.html must include preconnect resource hints");
console.log(`[PASS] Cache version & resource hints aligned (${activeVersion})`);

// 3. Curriculum CDN, Learned Index, App Config, and IELTS manifests + disk asset validation
const curriculumIndex = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "data/curriculum/index.json"), "utf8"));
const learnedIndex = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "data/curriculum/learned_index.json"), "utf8"));
const appConfig = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "data/config/app-config.json"), "utf8"));
const ieltsIndex = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "data/ielts/index.json"), "utf8"));
const helpers = await import(path.join(ROOT_DIR, "app-helpers.js"));

assert.ok(Array.isArray(curriculumIndex.lessons) && curriculumIndex.lessons.length >= 28, "Expected >= 28 student lessons in curriculum index");
assert.ok(curriculumIndex.lessons.length < 450, `Lesson count (${curriculumIndex.lessons.length}) approaching 500 Firestore map ceiling; shard user progress maps`);

let totalVocabCount = 0;
let totalQuizCount = 0;
let checkedAudioCount = 0;
let checkedVocabImgCount = 0;
const seenDates = new Set();

for (const entry of curriculumIndex.lessons) {
  assert.ok(entry.Date && /^[A-Za-z0-9_-]{1,64}$/.test(entry.Date), `Unsafe lesson Date key: ${entry.Date}`);
  assert.ok(!seenDates.has(entry.Date), `Duplicate lesson Date in index: ${entry.Date}`);
  seenDates.add(entry.Date);
  assert.equal("Reading_Passage" in entry, false, `Manifest entry ${entry.Date} must omit Reading_Passage`);
  assert.ok(entry.hash, `Manifest entry ${entry.Date} must include content hash`);

  const unitPath = path.join(ROOT_DIR, "data/curriculum/units", `${entry.Date}.json`);
  assert.ok(fs.existsSync(unitPath), `Missing unit chunk JSON: ${unitPath}`);
  const unitData = JSON.parse(fs.readFileSync(unitPath, "utf8"));
  assert.equal(unitData.date, entry.Date);
  assert.equal(unitData.vocab.length, entry.vocabCount);
  assert.equal(unitData.quiz.length, entry.quizCount);

  totalVocabCount += unitData.vocab.length;
  totalQuizCount += unitData.quiz.length;

  for (let qi = 0; qi < unitData.quiz.length; qi++) {
    const q = unitData.quiz[qi];
    const qType = String(q.Type || "").trim().toUpperCase();
    const qAns = String(q.Answer || "").trim().toUpperCase();
    assert.ok(String(q.Question || "").trim(), `Empty quiz question in ${entry.Date} #${qi + 1}`);
    assert.ok(String(q.Explanation || "").trim(), `Empty quiz explanation in ${entry.Date} #${qi + 1}`);
    if (qType === "MC") {
      const opts = [q.Option_A, q.Option_B, q.Option_C, q.Option_D].map((o) => String(o || "").trim());
      assert.ok(opts.every(Boolean), `MC question missing option in ${entry.Date} #${qi + 1}`);
      const normSet = new Set(opts.map((o) => o.toLowerCase()));
      assert.equal(normSet.size, 4, `Duplicate MC option text in ${entry.Date} #${qi + 1}: ${JSON.stringify(opts)}`);
      assert.ok(["A", "B", "C", "D"].includes(qAns), `Invalid MC answer ${qAns} in ${entry.Date} #${qi + 1}`);
    } else if (qType === "TFNG") {
      assert.ok(["TRUE", "FALSE", "NOT GIVEN"].includes(qAns), `Invalid TFNG answer ${qAns} in ${entry.Date} #${qi + 1}`);
    } else {
      assert.fail(`Unsupported student quiz Type ${qType} in ${entry.Date} #${qi + 1}`);
    }
  }

  for (const v of unitData.vocab) {
    const imgRel = String(v.Image_URL || "").trim();
    if (imgRel && !imgRel.startsWith("http")) {
      const diskPath = path.resolve(ROOT_DIR, imgRel);
      assert.ok(diskPath.startsWith(ROOT_DIR) && fs.existsSync(diskPath), `Missing vocab image for ${entry.Date}/${v.Word}: ${imgRel}`);
      checkedVocabImgCount += 1;
    }
    if (entry.Date === "2026-12-30") {
      const pSent = String(v.Practice_Sentence || "").trim();
      const pAns = String(v.Practice_Answer || "").trim();
      assert.ok(/_{3,}|\{\{BLANK\}\}/.test(pSent), `Unit 2026-12-30 vocab '${v.Word}' missing Practice_Sentence blank`);
      assert.ok(pAns.length > 0, `Unit 2026-12-30 vocab '${v.Word}' missing Practice_Answer`);
      const pGrade = helpers.gradeVocabPracticeAnswer(pAns.split("|")[0], pAns);
      assert.equal(pGrade.isCorrect, true, `Unit 2026-12-30 vocab '${v.Word}' Practice_Answer failed self-grade`);
    }
  }

  const passage = String(unitData.lesson?.Reading_Passage || "");
  for (const line of passage.split(/<br>|[\r\n]+/i)) {
    const m = line.trim().match(/^AUDIO:\s*(.+)$/i);
    if (m) {
      const audioRel = m[1].trim();
      if (audioRel && !audioRel.startsWith("http")) {
        const audioDiskPath = path.resolve(ROOT_DIR, audioRel);
        assert.ok(audioDiskPath.startsWith(ROOT_DIR) && fs.existsSync(audioDiskPath), `Missing listening audio for ${entry.Date}: ${audioRel}`);
        checkedAudioCount += 1;
      }
    }
    const imgM = line.trim().match(/^IMAGE:\s*(.+)$/i);
    if (imgM) {
      const imgRel = imgM[1].split("|")[0].trim();
      if (imgRel && !imgRel.startsWith("http")) {
        const imgDiskPath = path.resolve(ROOT_DIR, imgRel);
        assert.ok(imgDiskPath.startsWith(ROOT_DIR) && fs.existsSync(imgDiskPath), `Missing lesson image for ${entry.Date}: ${imgRel}`);
      }
    }
  }
}

assert.equal(learnedIndex.totalLessons, curriculumIndex.lessons.length, "learned_index.json lesson count mismatch");
assert.equal(learnedIndex.totalVocab, totalVocabCount, "learned_index.json vocab count mismatch");

assert.ok(Array.isArray(appConfig.shopRows) && appConfig.shopRows.length >= 60, "app-config.json missing shopRows");
for (const row of appConfig.shopRows) {
  const previewRel = String(row.previewImage || "").trim();
  if (previewRel && !previewRel.startsWith("http")) {
    const previewPath = path.resolve(ROOT_DIR, previewRel);
    assert.ok(previewPath.startsWith(ROOT_DIR) && fs.existsSync(previewPath), `Missing shop preview image: ${previewRel}`);
  }
}
assert.ok(Array.isArray(appConfig.settingRows) && appConfig.settingRows.length >= 5, "app-config.json missing settingRows");
assert.ok(Array.isArray(appConfig.tvRows) && appConfig.tvRows.length >= 10, "app-config.json missing tvRows");
assert.ok(Array.isArray(appConfig.thoughtRows) && appConfig.thoughtRows.length >= 100, "app-config.json missing thoughtRows");

function parseIeltsWordLimit(groupPrompt) {
  const u = String(groupPrompt || "").toUpperCase();
  if (!u) return null;
  const allowNum = u.includes("AND/OR A NUMBER") || u.includes("YEAR/DATE") || u.includes("A NUMBER");
  if (u.includes("ONE WORD ONLY")) return { maxWords: 1, allowNum };
  if (u.includes("ONE OR TWO WORDS") || u.includes("NO MORE THAN TWO WORDS")) return { maxWords: 2, allowNum };
  if (u.includes("NO MORE THAN THREE WORDS")) return { maxWords: 3, allowNum };
  if (u.includes("NO MORE THAN FOUR WORDS")) return { maxWords: 4, allowNum };
  if (u.includes("YEAR/DATE") || u.includes("WITH A NAME")) return { maxWords: 3, allowNum: true };
  return null;
}

function checkIeltsWordLimit(candidate, limit) {
  const tokens = String(candidate || "").trim().split(/\s+/).filter(Boolean);
  let words = 0;
  let nums = 0;
  for (const tok of tokens) {
    const clean = tok.replace(/^[.,;:!?"'()]+|[.,;:!?"'()]+$/g, "");
    if (!clean) continue;
    if (/^[$£€]?\d[\d,./\-–]*(?:st|nd|rd|th|s|%)?$/i.test(clean)) nums += 1;
    else words += 1;
  }
  if (limit.allowNum) {
    if (words <= limit.maxWords && nums <= 1) return true;
    return (words + nums) <= limit.maxWords;
  }
  return (words + nums) <= limit.maxWords;
}

assert.ok(Array.isArray(ieltsIndex.tests) && ieltsIndex.tests.length >= 10, "IELTS index missing tests");
let verifiedIeltsVariants = 0;
for (const testMeta of ieltsIndex.tests) {
  if (String(testMeta.Ready || "").toUpperCase() !== "TRUE") continue;
  const slug = String(testMeta.Test_ID || "").replace(/^ielts:/i, "");
  const chunkPath = path.join(ROOT_DIR, "data/ielts", `${slug}.json`);
  assert.ok(fs.existsSync(chunkPath), `Missing ready IELTS chunk: ${chunkPath}`);
  const chunk = JSON.parse(fs.readFileSync(chunkPath, "utf8"));
  assert.equal(chunk.questions?.length, 40, `Expected 40 questions in ${slug}.json`);

  for (const secNum of [1, 2, 3]) {
    const body = String(chunk.testMeta?.[`Section_${secNum}_Body`] || "").trim();
    assert.ok(body.length >= 120, `Section_${secNum}_Body empty or truncated in ${slug}.json`);
    const rel = String(chunk.testMeta?.[`Section_${secNum}_Image`] || "").trim();
    if (rel && !rel.startsWith("http")) {
      assert.ok(fs.existsSync(path.resolve(ROOT_DIR, rel)), `Missing IELTS section image: ${rel}`);
    }
  }

  let activeGroupPrompt = "";
  let activeSec = 0;
  const orderGroupCursor = new Map();
  const primaryAnswersMap = {};
  const reversedAnswersMap = {};
  const wrongAnswersMap = {};

  chunk.questions.forEach((q, idx) => {
    assert.equal(q.Q_Num, idx + 1, `${slug} Q_Num sequence mismatch at index ${idx}`);
    if (q.Section !== activeSec) {
      activeSec = q.Section;
      activeGroupPrompt = "";
    }
    if (q.Group_Prompt) activeGroupPrompt = String(q.Group_Prompt);

    const qType = String(q.Type || "").trim().toUpperCase();
    const cands = String(q.Answer || "").split("|").map((s) => s.trim()).filter(Boolean);
    assert.ok(cands.length >= 1, `${slug} Q${q.Q_Num} has empty Answer`);
    const gpUpper = activeGroupPrompt.toUpperCase();

    if (qType === "TFNG") {
      for (const c of cands) assert.ok(["TRUE", "FALSE", "NOT GIVEN"].includes(c.toUpperCase()), `${slug} Q${q.Q_Num} invalid TFNG answer ${c}`);
      assert.ok(!((gpUpper.includes("YES") || gpUpper.includes("NO")) && !gpUpper.includes("TRUE")), `${slug} Q${q.Q_Num} TFNG prompt mentions YES/NO`);
    } else if (qType === "YNNG") {
      for (const c of cands) assert.ok(["YES", "NO", "NOT GIVEN"].includes(c.toUpperCase()), `${slug} Q${q.Q_Num} invalid YNNG answer ${c}`);
      assert.ok(!((gpUpper.includes("TRUE") || gpUpper.includes("FALSE")) && !gpUpper.includes("YES")), `${slug} Q${q.Q_Num} YNNG prompt mentions TRUE/FALSE`);
    } else if (qType === "MC") {
      const pairs = String(q.Options || "").split("|").map((s) => s.trim()).filter(Boolean);
      const keys = new Set();
      const texts = new Set();
      for (const p of pairs) {
        const [k, txt] = p.split("::");
        assert.ok(k && txt, `${slug} Q${q.Q_Num} malformed MC option ${p}`);
        assert.ok(!keys.has(k.trim().toUpperCase()), `${slug} Q${q.Q_Num} duplicate MC key ${k}`);
        assert.ok(!texts.has(txt.trim().toLowerCase()), `${slug} Q${q.Q_Num} duplicate MC text ${txt}`);
        keys.add(k.trim().toUpperCase());
        texts.add(txt.trim().toLowerCase());
      }
      for (const c of cands) assert.ok(keys.has(c.toUpperCase()), `${slug} Q${q.Q_Num} MC answer ${c} not in options`);
    } else if (qType === "MULTI2") {
      assert.ok(!String(q.Options || "").includes("::"), `${slug} Q${q.Q_Num} MULTI2 Options must not contain '::' labels`);
      const validKeys = new Set(String(q.Options || "").split("|").map((s) => s.trim().toUpperCase()).filter(Boolean));
      for (const c of cands) {
        const parts = c.split(",").map((p) => p.trim().toUpperCase()).filter(Boolean);
        assert.equal(parts.length, 2, `${slug} Q${q.Q_Num} MULTI2 must have 2 letters: ${c}`);
        assert.notEqual(parts[0], parts[1], `${slug} Q${q.Q_Num} MULTI2 duplicate letter: ${c}`);
        for (const pt of parts) assert.ok(validKeys.has(pt), `${slug} Q${q.Q_Num} MULTI2 key ${pt} not in options`);
      }
    } else if (qType === "CHOICE_PILLS") {
      assert.ok(!String(q.Options || "").includes("::"), `${slug} Q${q.Q_Num} CHOICE_PILLS Options must not contain '::' labels`);
      const validKeys = new Set(String(q.Options || "").split("|").map((s) => s.trim().toUpperCase()).filter(Boolean));
      assert.ok(validKeys.size >= 2, `${slug} Q${q.Q_Num} CHOICE_PILLS must define at least 2 options`);
      for (const c of cands) assert.ok(validKeys.has(c.toUpperCase()), `${slug} Q${q.Q_Num} CHOICE_PILLS answer ${c} not in options`);
    } else if (qType === "FILL" || qType === "SHORT") {
      const lim = parseIeltsWordLimit(activeGroupPrompt);
      if (lim && !String(q.Audit_Note || "").trim()) {
        for (const c of cands) {
          assert.ok(checkIeltsWordLimit(c, lim), `${slug} Q${q.Q_Num} answer '${c}' exceeds word limit (${activeGroupPrompt})`);
        }
      }
    }

    const combinedPrompt = `${q.Question || ""} ${q.Group_Prompt || ""}`;
    assert.ok(
      !/\(([A-M](?:\s*[,/&]\s*[A-M])+[^)]*)\)|\[([A-M](?:\s*[,/&]\s*[A-M])+[^\]]*)\]/.test(combinedPrompt),
      `${slug} Q${q.Q_Num} prompt leaks answer letter list: ${combinedPrompt}`
    );
    assert.ok(
      !/\b(note:|official key|optional modifier|spoiler)\b/i.test(combinedPrompt),
      `${slug} Q${q.Q_Num} prompt contains meta-commentary: ${combinedPrompt}`
    );

    const og = String(q.Order_Group || "").trim();
    if (og) {
      const pos = orderGroupCursor.get(og) || 0;
      orderGroupCursor.set(og, pos + 1);
      primaryAnswersMap[String(idx)] = cands[pos % cands.length];
      reversedAnswersMap[String(idx)] = cands[(cands.length - 1 - pos) % cands.length];
    } else if (qType === "MULTI2") {
      primaryAnswersMap[String(idx)] = cands[0];
      reversedAnswersMap[String(idx)] = cands[0].split(",").reverse().join(",");
    } else {
      primaryAnswersMap[String(idx)] = cands[0];
      reversedAnswersMap[String(idx)] = cands[cands.length - 1];
    }
    wrongAnswersMap[String(idx)] = "__WRONG_SENTINEL_999__";
  });

  // Round-trip self-test through live gradeIeltsExam()
  const primaryGraded = helpers.gradeIeltsExam(chunk.questions, primaryAnswersMap);
  assert.equal(primaryGraded.correctCount, 40, `${slug} primary answers failed gradeIeltsExam round-trip (${primaryGraded.correctCount}/40)`);

  const reverseGraded = helpers.gradeIeltsExam(chunk.questions, reversedAnswersMap);
  assert.equal(reverseGraded.correctCount, 40, `${slug} reversed/last-variant answers failed gradeIeltsExam round-trip (${reverseGraded.correctCount}/40)`);

  const wrongGraded = helpers.gradeIeltsExam(chunk.questions, wrongAnswersMap);
  assert.equal(wrongGraded.correctCount, 0, `${slug} wrong sentinel answers unexpectedly scored > 0`);

  // Test every intermediate pipe-separated variant individually
  chunk.questions.forEach((q, idx) => {
    if (q.Order_Group) return;
    const cands = String(q.Answer || "").split("|").map((s) => s.trim()).filter(Boolean);
    for (const cand of cands) {
      const singleAttempt = { ...wrongAnswersMap, [String(idx)]: cand };
      const res = helpers.gradeIeltsExam(chunk.questions, singleAttempt);
      assert.equal(res.results[idx].isCorrect, true, `${slug} Q${q.Q_Num} variant '${cand}' rejected by gradeIeltsExam`);
      verifiedIeltsVariants += 1;
    }
  });
}
console.log(
  `[PASS] Verified ${curriculumIndex.lessons.length} student units (${totalVocabCount} vocab, ${totalQuizCount} quiz, `
  + `${checkedVocabImgCount} images, ${checkedAudioCount} audio tracks), config, and IELTS chunks (${verifiedIeltsVariants} answer variants round-tripped)`
);

// 4. Core pure module logic checks
const shop = await import(path.join(ROOT_DIR, "shop-catalog.js"));
const grid = await import(path.join(ROOT_DIR, "room-grid.js"));
const presets = await import(path.join(ROOT_DIR, "avatar-presets.js"));

assert.ok(Array.isArray(presets.SKIN_TONES) && presets.SKIN_TONES.length >= 5 && presets.DEFAULT_AVATAR.build === "balanced");
assert.equal(helpers.resolveXpProgress(0, 100).level, 1);
assert.equal(helpers.resolveXpProgress(2700, 100).isMaxNamedRank, true);
assert.equal(helpers.calculateShopPurchaseXp(200), 40);
assert.equal(helpers.calculateShopResalePrice(200) > 0, true);
assert.equal(helpers.toReviewQueueDocId("uid123", "ielts:gt-001"), "uid123__ielts_gt-001");
assert.equal(helpers.isSafeCurriculumUnitId("../bad"), false);
assert.equal(helpers.translateAuthError({ code: "client-offline" }).includes("離線"), true);
assert.equal(helpers.translateAuthError({ code: "resource-exhausted" }).includes("流量"), true);

const merged = helpers.buildMergedPendingReviewItems(
  [{ uid: "u1", email: "a@x.com", lessonDate: "2026-11-24", submittedAt: 200 }],
  [{ uid: "u1", email: "a@x.com", submittedLessons: { "2026-11-24": true }, approvedLessons: { "2026-11-24": true } }]
);
assert.equal(merged.length, 0, "Approved submissions must not appear in pending queue");

const legacyPillGraded = helpers.gradeIeltsExam(
  [{ Q_Num: 37, Type: "CHOICE_PILLS", Answer: "C", Options: "A|B|C" }],
  { "0": "C::USA" }
);
assert.equal(legacyPillGraded.correctCount, 1, "Legacy 'KEY::Label' choice values must still grade cleanly");
assert.equal(legacyPillGraded.results[0].userAnswer, "C");

assert.equal(helpers.gradeVocabPracticeAnswer("", "came out").submitted, false, "Empty input must not count as submitted");
assert.equal(helpers.gradeVocabPracticeAnswer("came out", "came out").isCorrect, true);
assert.equal(helpers.gradeVocabPracticeAnswer("  CAME   out. ", "came out").isCorrect, true);
assert.equal(helpers.gradeVocabPracticeAnswer("come out", "came out").isCorrect, false, "Wrong tense must be rejected");
assert.equal(helpers.gradeVocabPracticeAnswer("'d better", "had better|'d better").isCorrect, true);

const walkPath = grid.findShortestWalkPath({ x: -1.8, z: -1.8 }, { x: 1.8, z: 1.8 }, [{ minX: -0.4, maxX: 0.4, minZ: -0.4, maxZ: 0.4 }]);
assert.ok(walkPath.length >= 2, "Room walk pathfinder must steer around obstacle");
assert.ok(shop.SHOP_CATALOG.length >= 60, "Shop catalog must load cleanly");

console.log("[PASS] Pure logic regression checks passed");
