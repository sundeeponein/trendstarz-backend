import { pickMetaAccount } from "./meta-account-picker";

const page = (id: string, username: string | null = null) => ({
  id, name: `Page ${id}`, username, link: null, followersCount: 10,
});
const meta = (pages: any[] = [], ig: any = {}) => ({
  fetchFacebookPages: jest.fn().mockResolvedValue(pages),
  fetchMetaUserId: jest.fn().mockResolvedValue("9001"),
  fetchInstagramAccount: jest
    .fn()
    .mockResolvedValue({ id: "178", appScopedId: "55", username: "User_B", followersCount: 500, ...ig }),
});

describe("pickMetaAccount", () => {
  it.each([[["https://www.instagram.com/user_b/"]], [["", null]]])(
    "connects the signed-in Instagram when the profile names it or names none (%j)",
    async (declared) => {
      const m = meta();
      await expect(pickMetaAccount(m, "instagram", "t", declared)).resolves.toEqual({
        facebookPageId: null, instagramBusinessAccountId: "178", handle: "User_B", followersCount: 500, metaUserId: "55",
      });
      expect(m.fetchFacebookPages).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["a different Instagram than the profile's", "instagram", meta(), ["someone_else"], "account_mismatch"],
    ["an Instagram without a username when the profile names one", "instagram", meta([], { username: null }), ["x"], "account_mismatch"],
    ["a personal Instagram", "instagram", meta([], { id: "" }), [], "no_instagram"],
    ["no Page shared", "facebook", meta([]), ["some.page"], "no_page"],
    ["a different Page than the profile's", "facebook", meta([page("11111")]), ["other.page"], "account_mismatch"],
    ["several Pages and none on the profile", "facebook", meta([page("11111"), page("22222")]), [], "choose_account"],
  ] as const)("refuses %s", async (_n, platform, m, declared, code) => {
    await expect(pickMetaAccount(m, platform, "t", [...declared])).rejects.toMatchObject({ code });
  });

  it("passes a Meta failure on instead of treating it as 'no account'", async () => {
    const m = meta();
    m.fetchInstagramAccount.mockRejectedValue(new Error("Meta down"));
    await expect(pickMetaAccount(m, "instagram", "t", [])).rejects.toThrow("Meta down");
  });

  it("matches a Facebook Page by username", async () => {
    const m = meta([page("11111", "One.Page"), page("22222", "Two.Page")]);
    await expect(pickMetaAccount(m, "facebook", "t", ["two.page"])).resolves.toMatchObject({
      facebookPageId: "22222", metaUserId: "9001",
    });
  });
});
