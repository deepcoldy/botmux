import { afterEach, describe, expect, it } from "vitest";
import { buildCanonicalFinalReplyCard } from "../src/im/lark/md-card.js";
import { replyFooterPresentation } from "../src/services/reply-card-render.js";
import {
  clearReplyFooterSessionHome, guardReplyFooterSessionName, noteReplyFooterHomeMessage, noteReplyFooterHomeReply, setReplyFooterSessionHome,
} from "../src/im/lark/reply-footer-home.js";

const card = buildCanonicalFinalReplyCard({ brand: "", markdown: "答复",
  presentation: replyFooterPresentation({ replyFooterSession: true }, "a1b2c3d4-rest", "接口改造") });
const kept = (content: string) => content.includes("接口改造") && content.includes("sid: a1b2c3d4");
const stripped = (content: string) => !content.includes("接口改造") && content.includes("sid: a1b2c3d4");

afterEach(() => clearReplyFooterSessionHome());

describe("outbound reply-footer session name backstop", () => {
  it("passes content through when no session home is registered (daemon)", () => {
    expect(guardReplyFooterSessionName({ chatId: "oc_other" }, card, "interactive")).toBe(card);
  });

  it("keeps the name only for the session chat and its known messages", () => {
    setReplyFooterSessionHome("oc_home", ["om_root", undefined, "om_turn"]);
    expect(kept(guardReplyFooterSessionName({ chatId: "oc_home" }, card, "interactive"))).toBe(true);
    expect(kept(guardReplyFooterSessionName({ messageId: "om_root" }, card, "interactive"))).toBe(true);
    expect(kept(guardReplyFooterSessionName({ messageId: "om_turn" }, card, "interactive"))).toBe(true);
    expect(stripped(guardReplyFooterSessionName({ chatId: "oc_other" }, card, "interactive"))).toBe(true);
    expect(stripped(guardReplyFooterSessionName({ messageId: "om_foreign" }, card, "interactive"))).toBe(true);
    expect(stripped(guardReplyFooterSessionName({ userOpenId: "ou_asker" }, card, "interactive"))).toBe(true);
    // 非卡片内容不动。
    expect(guardReplyFooterSessionName({ chatId: "oc_other" }, "接口改造", "text")).toBe("接口改造");
  });

  it("treats a message newly created in the session chat as home", () => {
    setReplyFooterSessionHome("oc_home", ["om_root"]);
    noteReplyFooterHomeMessage("oc_other", "om_elsewhere");
    noteReplyFooterHomeMessage("oc_home", "om_new_topic");
    expect(kept(guardReplyFooterSessionName({ messageId: "om_new_topic" }, card, "interactive"))).toBe(true);
    expect(stripped(guardReplyFooterSessionName({ messageId: "om_elsewhere" }, card, "interactive"))).toBe(true);
  });

  it("treats a reply to a home message, or one placed in the home chat, as home", () => {
    setReplyFooterSessionHome("oc_home", ["om_root"]);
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
    setReplyFooterSessionHome("oc_home", []);
    const signed = buildCanonicalFinalReplyCard({ brand: "", markdown: "答复", executionDurationMs: 5000,
      presentation: replyFooterPresentation({ replyFooterSession: true }, "a1b2c3d4-rest") });
    expect(signed).toContain("\u2063\u2063\u2063\u2063");
    expect(guardReplyFooterSessionName({ chatId: "oc_other" }, signed, "interactive")).toBe(signed);
  });
});
