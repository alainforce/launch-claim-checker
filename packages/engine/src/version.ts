/** Bump whenever a prompt changes meaning (e.g. the Week 3 step 4 pre-release rule). Stored with each
 *  check run in the product, so results made with older prompts are not silently reused. */
// 2: pre-release context rule in the judge and second-check prompts (decision 8)
// 3: section-wise extraction (title + headings as context), no change authors in evidence, reason rule,
//    "not measured / not tested" is a lack of evidence (with an exception for claims that say it was done)
// 4: "A date without a year refers to the year of the release being checked." in both judge prompts (C01)
// 5: issue descriptions capped at 1,000 chars, page bodies at 2,500, both marked "[...shortened]", with a rule in
//    both judge prompts; only the most relevant descoped issues are selected (Kafka eval)
//    + a hidden "analysis" field before "verdict" in both judge replies (live-demo C01 verdict-first flip)
export const PROMPT_VERSION = 5;
