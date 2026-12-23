import { afterEach, describe, expect, it } from "vitest";
import { buildCanonicalFinalReplyCard } from "../src/im/lark/md-card.js";
import { markGroupContextCardPurpose } from "../src/im/lark/group-context-card.js";
import { replyFooterPresentation } from "../src/services/reply-card-render.js";
import {
  clearReplyFooterSessionHome, guardReplyFooterSessionName, noteReplyFooterHomeMessage, noteReplyFooterHomeReply,
  replyCardRecordBelongsToHome, setReplyFooterSessionHome,
} from "../src/im/lark/reply-footer-home.js";

const card = buildCanonicalFinalReplyCard({ brand: "", markdown: "答复",
  presentation: replyFooterPresentation({ replyFooterSession: true }, "a1b2c3d4-rest", "接口改造") });
const compactCard = buildCanonicalFinalReplyCard({ brand: "", markdown: "答复", executionDurationMs: 5000,
  presentation: replyFooterPresentation({ replyFooterSession: true, replyFooterCompact: true }, "a1b2c3d4-rest", "接口改造") });
const kept = (content: string) => content.includes("接口改造") && !content.includes("sid:");
const stripped = (content: string) => !content.includes("接口改造") && content.includes("sid: a1b2c3d4");

afterEach(() => clearReplyFooterSessionHome());

describe("outbound reply-footer session name backstop", () => {
  it("drops the name entirely when the registered session has no usable short ID", () => {
    setReplyFooterSessionHome("oc_home", ["om_root"]);
    const out = guardReplyFooterSessionName({ chatId: "oc_other" }, card, "interactive");
    expect(out).not.toContain("接口改造");
    expect(out).not.toContain("sid:");
    expect(kept(guardReplyFooterSessionName({ chatId: "oc_home" }, card, "interactive"))).toBe(true);
  });

  it("passes content through when no session home is registered (daemon)", () => {
    expect(guardReplyFooterSessionName({ chatId: "oc_other" }, card, "interactive")).toBe(card);
  });

  it("keeps the name only for the session chat and its known messages", () => {
    setReplyFooterSessionHome("oc_home", ["om_root", undefined, "om_turn"], "a1b2c3d4-rest");
    expect(kept(guardReplyFooterSessionName({ chatId: "oc_home" }, card, "interactive"))).toBe(true);
    expect(kept(guardReplyFooterSessionName({ messageId: "om_root" }, card, "interactive"))).toBe(true);
    expect(kept(guardReplyFooterSessionName({ messageId: "om_turn" }, card, "interactive"))).toBe(true);
    expect(stripped(guardReplyFooterSessionName({ chatId: "oc_other" }, card, "interactive"))).toBe(true);
    expect(stripped(guardReplyFooterSessionName({ messageId: "om_foreign" }, card, "interactive"))).toBe(true);
    expect(stripped(guardReplyFooterSessionName({ userOpenId: "ou_asker" }, card, "interactive"))).toBe(true);
    // 非卡片内容不动。
    expect(guardReplyFooterSessionName({ chatId: "oc_other" }, "接口改造", "text")).toBe("接口改造");
  });

  it("swaps the leading name of a compact footer everywhere outside the session chat", () => {
    setReplyFooterSessionHome("oc_home", ["om_root"], "a1b2c3d4-rest");
    for (const sent of [compactCard, markGroupContextCardPurpose(markGroupContextCardPurpose(compactCard, "message"), "turn-message")]) {
      expect(guardReplyFooterSessionName({ chatId: "oc_home" }, sent, "interactive")).toBe(sent);
      for (const away of [{ chatId: "oc_other" }, { messageId: "om_foreign" }, { userOpenId: "ou_asker" }]) {
        expect(stripped(guardReplyFooterSessionName(away, sent, "interactive"))).toBe(true);
      }
    }
  });

  it("treats a message newly created in the session chat as home", () => {
    setReplyFooterSessionHome("oc_home", ["om_root"], "a1b2c3d4-rest");
    noteReplyFooterHomeMessage("oc_other", "om_elsewhere");
    noteReplyFooterHomeMessage("oc_home", "om_new_topic");
    expect(kept(guardReplyFooterSessionName({ messageId: "om_new_topic" }, card, "interactive"))).toBe(true);
    expect(stripped(guardReplyFooterSessionName({ messageId: "om_elsewhere" }, card, "interactive"))).toBe(true);
  });

  it("treats a reply to a home message, or one placed in the home chat, as home", () => {
    setReplyFooterSessionHome("oc_home", ["om_root"], "a1b2c3d4-rest");
    noteReplyFooterHomeReply("om_root", "om_card");
    noteReplyFooterHomeReply("om_foreign", "om_foreign_reply");
    noteReplyFooterHomeReply("om_foreign", "om_home_chat_reply", "oc_home");
    noteReplyFooterHomeReply("om_foreign", "om_other_chat_reply", "oc_other");
    expect(kept(guardReplyFooterSessionName({ messageId: "om_card" }, card, "interactive"))).toBe(true);
    expect(kept(guardReplyFooterSessionName({ messageId: "om_home_chat_reply" }, card, "interactive"))).toBe(true);
    expect(stripped(guardReplyFooterSessionName({ messageId: "om_foreign_reply" }, card, "interactive"))).toBe(true);
    expect(stripped(guardReplyFooterSessionName({ messageId: "om_other_chat_reply" }, card, "interactive"))).toBe(true);
  });

  it("does not mistake an ordinary signed footer for a session name", () => {
    setReplyFooterSessionHome("oc_home", [], "a1b2c3d4-rest");
    const signed = buildCanonicalFinalReplyCard({ brand: "", markdown: "答复", executionDurationMs: 5000,
      presentation: replyFooterPresentation({ replyFooterSession: true }, "a1b2c3d4-rest") });
    expect(signed).toContain("\u2063\u2063\u2063\u2063");
    expect(guardReplyFooterSessionName({ chatId: "oc_other" }, signed, "interactive")).toBe(signed);
  });
});

describe("replyCardRecordBelongsToHome (cross-process unified PATCH topic binding)", () => {
  const threadHome = { chatId: "oc_home", scope: "thread", rootMessageId: "om_root" };

  it("accepts a provider-proven create in the session thread", () => {
    expect(replyCardRecordBelongsToHome(
      { chatId: "oc_home", rootId: "om_root", deliveredTarget: { mode: "thread", rootMessageId: "om_root" } },
      threadHome)).toBe(true);
  });

  it("rejects a card actually created in another topic even though chatId matches", () => {
    // Kimi R1 P2: progress --reply-to om_other_topic_msg detoured the create;
    // deliveredTarget proves the quote anchor in the other topic.
    expect(replyCardRecordBelongsToHome(
      { chatId: "oc_home", rootId: "om_root",
        deliveredTarget: { mode: "quote", rootMessageId: "om_other_topic_msg" } },
      threadHome)).toBe(false);
  });

  it("rejects a thread target whose root differs from the session root", () => {
    expect(replyCardRecordBelongsToHome(
      { chatId: "oc_home", deliveredTarget: { mode: "thread", rootMessageId: "om_other_root" } },
      threadHome)).toBe(false);
  });

  it("rejects plain top-level and quote targets that cannot prove the home thread", () => {
    expect(replyCardRecordBelongsToHome(
      { chatId: "oc_home", deliveredTarget: { mode: "plain", chatId: "oc_home" } }, threadHome)).toBe(false);
    expect(replyCardRecordBelongsToHome(
      { chatId: "oc_home", deliveredTarget: { mode: "quote", rootMessageId: "om_some_msg" } }, threadHome)).toBe(false);
  });

  it("does not trust prepared rootId when deliveredTarget is absent (legacy record fail-closed)", () => {
    // Pre-2026-11-27 records have rootId but no deliveredTarget; rootId is the
    // home anchor even for a detoured cross-topic message.
    expect(replyCardRecordBelongsToHome({ chatId: "oc_home", rootId: "om_root" }, threadHome)).toBe(false);
    expect(replyCardRecordBelongsToHome({ chatId: "oc_home", rootId: "om_other_root" }, threadHome)).toBe(false);
  });

  it("accepts a thread deliveredTarget even when prepared rootId differs", () => {
    // deliveredTarget is the provider-proven location and is authoritative.
    expect(replyCardRecordBelongsToHome(
      { chatId: "oc_home", rootId: "om_root", deliveredTarget: { mode: "thread", rootMessageId: "om_root" } },
      threadHome)).toBe(true);
  });

  it("fails closed when no topic evidence exists", () => {
    expect(replyCardRecordBelongsToHome({ chatId: "oc_home" }, threadHome)).toBe(false);
    expect(replyCardRecordBelongsToHome(undefined, threadHome)).toBe(false);
    expect(replyCardRecordBelongsToHome(null, threadHome)).toBe(false);
  });

  it("requires the same chat and rejects a thread receipt observed in another chat", () => {
    expect(replyCardRecordBelongsToHome(
      { chatId: "oc_other", deliveredTarget: { mode: "thread", rootMessageId: "om_root" } }, threadHome)).toBe(false);
    expect(replyCardRecordBelongsToHome(
      { chatId: "oc_home", deliveredTarget: { mode: "thread", rootMessageId: "om_root", chatId: "oc_other" } }, threadHome)).toBe(false);
  });

  it("requires delivery evidence for the whole chat in chat scope", () => {
    const chatHome = { chatId: "oc_home", scope: "chat", rootMessageId: "om_root" };
    expect(replyCardRecordBelongsToHome(
      { chatId: "oc_home", deliveredTarget: { mode: "plain", chatId: "oc_home" } }, chatHome)).toBe(true);
    expect(replyCardRecordBelongsToHome(
      { chatId: "oc_home", deliveredTarget: { mode: "thread", rootMessageId: "om_anything", chatId: "oc_home" } }, chatHome)).toBe(true);
    expect(replyCardRecordBelongsToHome(
      { chatId: "oc_home", deliveredTarget: { mode: "quote", rootMessageId: "om_anything", chatId: "oc_home" } }, chatHome)).toBe(true);
    // A legacy record, a non-plain target without its observed chat, and an
    // actually foreign target are all unknown/not-home rather than same-chat proof.
    expect(replyCardRecordBelongsToHome({ chatId: "oc_home", rootId: "om_anything" }, chatHome)).toBe(false);
    expect(replyCardRecordBelongsToHome(
      { chatId: "oc_home", deliveredTarget: { mode: "thread", rootMessageId: "om_anything" } }, chatHome)).toBe(false);
    expect(replyCardRecordBelongsToHome(
      { chatId: "oc_home", deliveredTarget: { mode: "thread", rootMessageId: "om_anything", chatId: "oc_foreign" } }, chatHome)).toBe(false);
    expect(replyCardRecordBelongsToHome(
      { chatId: "oc_other", deliveredTarget: { mode: "plain", chatId: "oc_other" } }, chatHome)).toBe(false);
  });
});
