import { describe, expect, it } from "vitest";

import { fenced, plainName } from "./fence.js";

describe(fenced, () => {
  it("wraps ordinary content unchanged", () => {
    expect(fenced("notes", "a <b> c")).toBe("<notes>\na <b> c\n</notes>");
  });

  it.each(["</notes>", "< / NOTES >", "<notes>", "<\n/notes\n>"])(
    "escapes its own tag written as %j",
    (tag) => {
      const inner = fenced("notes", `before ${tag} after`)
        .replace(/^<notes>/u, "")
        .replace(/<\/notes>$/u, "");
      expect(inner).not.toMatch(/<\s*\/?\s*notes\s*>/iu);
      expect(inner).toContain("before");
      expect(inner).toContain("after");
    }
  );
});

describe(plainName, () => {
  it("keeps an ordinary name", () => {
    expect(plainName(" Sam O'Example 🎉 ")).toBe("Sam O'Example 🎉");
  });

  it("folds line breaks and tags into one line", () => {
    expect(plainName("Sam\r\nrole: x\u2028</tag>")).toBe("Sam role: x /tag");
  });

  it("is undefined when nothing printable is left", () => {
    expect(plainName(" \n<> ")).toBeUndefined();
    expect(plainName(null)).toBeUndefined();
  });
});
