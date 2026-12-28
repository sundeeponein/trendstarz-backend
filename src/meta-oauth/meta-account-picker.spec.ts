import { pickMetaAccount } from "./meta-account-picker";

const page = (id: string, username: string | null = null) => ({
  id, name: `Page ${id}`, username, link: null, followersCount: 10,
});
const ig = (id: string, username: string | null, pageId = "p1") => ({ id, pageId, username, followersCount: 500 });
const meta = (pages: any[] = [], igs: any[] = [ig("178", "User_B")]) => ({
  fetchFacebookPages: jest.fn().mockResolvedValue(pages),
  fetchMetaUserId: jest.fn().mockResolvedValue("9001"),
  fetchInstagramAccounts: jest.fn().mockResolvedValue(igs),
});

describe("pickMetaAccount", () => {
  it.each([[["https://www.instagram.com/user_b/"]], [["", null]]])(
    "connects the Instagram linked to a shared Page when the profile names it or names none (%j)",
    async (declared) => {
      const m = meta();
      await expect(pickMetaAccount(m, "instagram", "t", declared)).resolves.toEqual({
        facebookPageId: null, instagramBusinessAccountId: "178", handle: "User_B", profileHandle: "User_B", followersCount: 500, metaUserId: "9001",
      });
      expect(m.fetchFacebookPages).not.toHaveBeenCalled();
    },
  );

  it("picks the profile's Instagram when several Pages have one linked", async () => {
    const m = meta([], [ig("1", "first", "p1"), ig("2", "user_b", "p2")]);
    await expect(pickMetaAccount(m, "instagram", "t", ["@User_B"])).resolves.toMatchObject({ instagramBusinessAccountId: "2" });
  });

  it.each([
    ["a different Instagram than the profile's", "instagram", meta(), ["someone_else"], "account_mismatch"],
    ["an Instagram without a username", "instagram", meta([], [ig("178", null)]), [], "no_instagram"],
    ["no Instagram linked to any shared Page", "instagram", meta([], []), [], "no_instagram"],
    ["several Instagram accounts and none on the profile", "instagram", meta([], [ig("1", "a"), ig("2", "b")]), [], "choose_account"],
    ["no Page shared", "facebook", meta([]), ["some.page"], "no_page"],
    ["a different Page than the profile's", "facebook", meta([page("11111")]), ["other.page"], "account_mismatch"],
    ["several Pages and none on the profile", "facebook", meta([page("11111"), page("22222")]), [], "choose_account"],
  ] as const)("refuses %s", async (_n, platform, m, declared, code) => {
    await expect(pickMetaAccount(m, platform, "t", [...declared])).rejects.toMatchObject({ code });
  });

  it("passes a Meta failure on instead of treating it as 'no account'", async () => {
    const m = meta();
    m.fetchInstagramAccounts.mockRejectedValue(new Error("Meta down"));
    await expect(pickMetaAccount(m, "instagram", "t", [])).rejects.toThrow("Meta down");
  });

  it("matches a Facebook Page by username", async () => {
    const m = meta([page("11111", "One.Page"), page("22222", "Two.Page")]);
    await expect(pickMetaAccount(m, "facebook", "t", ["two.page"])).resolves.toMatchObject({
      facebookPageId: "22222", metaUserId: "9001",
    });
  });
  it("matches a Facebook Page by its display name, ignoring case and spaces", async () => {
    const named = (id: string, name: string, username: string | null) => ({ ...page(id, username), name });
    for (const declared of ["DearChef", "dear chef", "Dear Chef!"]) {
      const m = meta([named("11111", "Other Page", "other"), named("22222", "DearChef", "dearchefs")]);
      await expect(pickMetaAccount(m, "facebook", "t", [declared])).resolves.toMatchObject({
        facebookPageId: "22222", profileHandle: "dearchefs",
      });
    }
  });

  it("prefers a username match and never guesses between two Pages with the same name", async () => {
    const named = (id: string, name: string, username: string | null) => ({ ...page(id, username), name });
    const byUsername = meta([named("11111", "chefpage", "xpage1"), named("22222", "Other", "chefpage")]);
    await expect(pickMetaAccount(byUsername, "facebook", "t", ["chefpage"])).resolves.toMatchObject({ facebookPageId: "22222" });
    const twins = meta([named("11111", "Dear Chef", "a1"), named("22222", "Dear Chef", "a2")]);
    await expect(pickMetaAccount(twins, "facebook", "t", ["Dear Chef"])).rejects.toMatchObject({ code: "choose_account" });
  });

  it("names the accounts it found and the one on the profile when they differ", async () => {
    await expect(pickMetaAccount(meta(), "instagram", "t", ["@someone_else"])).rejects.toMatchObject({
      code: "account_mismatch", details: { found: ["User_B"], expected: "someone_else" },
    });
    const m = meta([page("11111", "One.Page"), page("22222")]);
    await expect(pickMetaAccount(m, "facebook", "t", ["other.page"])).rejects.toMatchObject({
      details: { found: ["One.Page", "Page 22222"], expected: "other.page" },
    });
  });
});
