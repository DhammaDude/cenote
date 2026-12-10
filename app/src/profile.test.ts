import { describe, expect, it } from "vitest";
import { imageType, initials, linkProblem, profileProblem } from "./profile";

const H = "a".repeat(64);

describe("linkProblem", () => {
  it("accepts https links on the right site", () => {
    expect(linkProblem("website", "https://example.org/about")).toBeNull();
    expect(linkProblem("instagram", "https://www.instagram.com/nodewell")).toBeNull();
    expect(linkProblem("x", "https://twitter.com/nodewell")).toBeNull();
    expect(linkProblem("youtube", "https://youtu.be/abc")).toBeNull();
  });
  it("refuses other schemes and logins", () => {
    expect(linkProblem("website", "http://example.org")).not.toBeNull();
    expect(linkProblem("website", "javascript:alert(1)")).not.toBeNull();
    expect(linkProblem("website", "https://user:pw@example.org")).not.toBeNull();
    expect(linkProblem("website", "example.org")).not.toBeNull();
  });
  it("refuses a social link that points somewhere else", () => {
    expect(linkProblem("instagram", "https://instagram.com.evil.example/x")).not.toBeNull();
    expect(linkProblem("instagram", "https://evilinstagram.com/x")).not.toBeNull();
    expect(linkProblem("linkedin", "https://example.org/in/x")).not.toBeNull();
  });
});

describe("profileProblem", () => {
  it("accepts a full showcase and an empty one", () => {
    expect(profileProblem({})).toBeNull();
    expect(
      profileProblem({
        logo: H,
        cover: H,
        gallery: [H, H, H],
        about: "We grow tomatoes.",
        location: "Leamington, Ontario",
        links: [
          { kind: "website", url: "https://example.org" },
          { kind: "instagram", url: "https://instagram.com/x" },
        ],
      }),
    ).toBeNull();
  });
  it("refuses bad references, too many pictures and long text", () => {
    expect(profileProblem({ logo: "nope" })).not.toBeNull();
    expect(profileProblem({ gallery: [H, H, H, H] })).not.toBeNull();
    expect(profileProblem({ about: "x".repeat(1501) })).not.toBeNull();
    expect(profileProblem({ location: 5 })).not.toBeNull();
    expect(profileProblem(null)).not.toBeNull();
    expect(profileProblem([])).not.toBeNull();
  });
  it("refuses bad or repeated links", () => {
    expect(profileProblem({ links: [{ kind: "myspace", url: "https://myspace.com" }] })).not.toBeNull();
    expect(profileProblem({ links: [{ kind: "x", url: "https://example.org" }] })).not.toBeNull();
    expect(
      profileProblem({
        links: [
          { kind: "website", url: "https://a.example" },
          { kind: "website", url: "https://b.example" },
        ],
      }),
    ).not.toBeNull();
  });
});

describe("imageType", () => {
  it("knows images by their first bytes", () => {
    expect(imageType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0]))).toBe("image/png");
    expect(imageType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(imageType(new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 "))).toBe("image/webp");
    expect(imageType(new TextEncoder().encode("<svg onload=x>"))).toBeNull();
  });
});

describe("initials", () => {
  it("gives two letters without the demo marker", () => {
    expect(initials("Northfield Greenhouses (demo)")).toBe("NG");
    expect(initials("Nodewell")).toBe("NO");
  });
});
