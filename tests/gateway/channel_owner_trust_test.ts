/**
 * Unit and property tests for the gateway owner trust decision.
 */
import { assert, assertEquals } from "@std/assert";
import {
  applyChannelOwnerTrust,
  decideChannelOwnerTrust,
} from "../../src/gateway/channel_owner_trust.ts";
import type { ChannelMessage } from "../../src/channels/types.ts";

const base: ChannelMessage = { content: "hi", sessionId: "telegram-1" };

Deno.test("decideChannelOwnerTrust: owner iff identity matches and adapter claims owner", () => {
  const cases: ReadonlyArray<
    readonly [
      string | undefined,
      string | undefined,
      boolean | undefined,
      boolean,
      string,
    ]
  > = [
    ["42", "42", true, true, "owner_identity_matched"],
    ["42", "43", true, false, "sender_not_owner"],
    ["42", undefined, true, false, "owner_identity_unconfigured"],
    ["42", "", true, false, "owner_identity_unconfigured"],
    [undefined, "42", true, false, "sender_not_owner"],
    ["", "", true, false, "owner_identity_unconfigured"],
    ["42", "42", false, false, "no_owner_claim"],
    ["42", "42", undefined, false, "no_owner_claim"],
    ["7", "42", false, false, "sender_not_owner"],
  ];
  for (const [senderId, ownerSenderId, isOwner, expected, reason] of cases) {
    const decision = decideChannelOwnerTrust({
      channelType: "telegram",
      msg: { ...base, senderId, isOwner },
      ownerSenderId,
    });
    assertEquals(decision, { isOwner: expected, reason });
  }
});

Deno.test("decideChannelOwnerTrust: no normalisation beyond the adapters' exact match", () => {
  for (const near of ["+15551234567", " 15551234567", "15551234567 ", ""]) {
    assert(
      !decideChannelOwnerTrust({
        channelType: "whatsapp",
        msg: { ...base, senderId: near, isOwner: true },
        ownerSenderId: "15551234567",
      }).isOwner,
    );
  }
  assert(
    !decideChannelOwnerTrust({
      channelType: "googlechat",
      msg: { ...base, senderId: "Owner@Example.com", isOwner: true },
      ownerSenderId: "owner@example.com",
    }).isOwner,
  );
});

Deno.test("applyChannelOwnerTrust: downgraded claim gets PUBLIC taint, input not mutated", () => {
  const msg: ChannelMessage = { ...base, senderId: "9", isOwner: true };
  const out = applyChannelOwnerTrust({
    channelType: "discord",
    msg,
    ownerSenderId: "1",
  });
  assertEquals(out.isOwner, false);
  assertEquals(out.sessionTaint, "PUBLIC");
  assertEquals(msg.isOwner, true);
  const owner: ChannelMessage = { ...base, senderId: "1", isOwner: true };
  assertEquals<ChannelMessage>(
    applyChannelOwnerTrust({
      channelType: "discord",
      msg: owner,
      ownerSenderId: "1",
    }),
    owner,
  );
  const undecided = applyChannelOwnerTrust({
    channelType: "discord",
    msg: { ...base, senderId: "9" },
    ownerSenderId: "1",
  });
  assertEquals(undecided.isOwner, false);
});

/** Deterministic PRNG (mulberry32) so the property test is reproducible. */
function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

Deno.test("property: no adapter output makes a non-owner sender owner", () => {
  const rand = seededRandom(20261209);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
  const ids = [
    undefined,
    "",
    "42",
    "042",
    "42 ",
    "+15551234567",
    "15551234567",
    "owner@example.com",
    "OWNER@example.com",
    "unknown",
  ];
  for (let i = 0; i < 5000; i++) {
    const ownerSenderId = pick(ids);
    const msg: ChannelMessage = {
      content: pick(["hi", "/clear", "/connect", "/model"]),
      sessionId: pick([undefined, "s-1", "s-group-1"]),
      senderId: pick(ids),
      isOwner: pick([true, false, undefined]),
      isGroup: pick([true, false, undefined]),
      groupId: pick([undefined, "g1"]),
      sessionTaint: pick([undefined, "PUBLIC", "RESTRICTED"] as const),
    };
    const out = applyChannelOwnerTrust({
      channelType: pick([
        "telegram",
        "discord",
        "whatsapp",
        "googlechat",
        "signal",
      ]),
      msg,
      ownerSenderId,
    });
    const legitimate = ownerSenderId !== undefined && ownerSenderId !== "" &&
      msg.senderId === ownerSenderId && msg.isOwner === true;
    assertEquals(
      out.isOwner === true,
      legitimate,
      JSON.stringify({ msg, ownerSenderId }),
    );
    if (!legitimate) assertEquals(out.isOwner, false);
  }
});

Deno.test("applyChannelOwnerTrust: a gateway-decided non-owner is not re-decided", () => {
  const first = applyChannelOwnerTrust({
    channelType: "telegram",
    msg: { ...base, senderId: "9", isOwner: true },
    ownerSenderId: "1",
  });
  assert(Object.isFrozen(first));
  // Second layer (routing) with any identity: same frozen object, still
  // non-owner — trust can only be lowered, never raised.
  const second = applyChannelOwnerTrust({
    channelType: "telegram",
    msg: first,
    ownerSenderId: "9",
  });
  assertEquals(second, first);
  assert(second === first);
  assertEquals(second.isOwner, false);
});

Deno.test("applyChannelOwnerTrust: a decided owner is re-verified by the next layer", () => {
  const owner = applyChannelOwnerTrust({
    channelType: "telegram",
    msg: { ...base, senderId: "1", isOwner: true },
    ownerSenderId: "1",
  });
  assertEquals(owner.isOwner, true);
  const elsewhere = applyChannelOwnerTrust({
    channelType: "telegram",
    msg: owner,
    ownerSenderId: "2",
  });
  assertEquals(elsewhere.isOwner, false);
});

Deno.test("applyChannelOwnerTrust: adapter fields are read once (no accessor flip)", () => {
  let senderReads = 0;
  const flipping = {
    content: "x",
    isOwner: true,
    get senderId() {
      return senderReads++ === 0 ? "1" : "9";
    },
  } as ChannelMessage;
  const out = applyChannelOwnerTrust({
    channelType: "telegram",
    msg: flipping,
    ownerSenderId: "1",
  });
  // Whatever the decision, the returned message must carry the sender it
  // was decided on.
  assertEquals(out.isOwner, out.senderId === "1");
});
