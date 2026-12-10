import { SHA256_HEX } from "./uploadMessage";

// A raise's public showcase: logo, cover, gallery, an about text and links.
// It lives inside the public terms, so the terms hash on chain covers it too:
// nobody can swap a raise's pictures or links after backers have seen them.
// Pictures are public images in the content-addressed store, referenced by hash.

export const LINK_KINDS = ["website", "instagram", "x", "facebook", "linkedin", "youtube", "tiktok"] as const;
export type LinkKind = (typeof LINK_KINDS)[number];

export const LINK_LABEL: Record<LinkKind, string> = {
  website: "Website",
  instagram: "Instagram",
  x: "X",
  facebook: "Facebook",
  linkedin: "LinkedIn",
  youtube: "YouTube",
  tiktok: "TikTok",
};

/** Hosts a link of each kind must point to, so a link labelled Instagram really goes to Instagram. */
const LINK_HOSTS: Record<Exclude<LinkKind, "website">, string[]> = {
  instagram: ["instagram.com"],
  x: ["x.com", "twitter.com"],
  facebook: ["facebook.com", "fb.com"],
  linkedin: ["linkedin.com"],
  youtube: ["youtube.com", "youtu.be"],
  tiktok: ["tiktok.com"],
};

export type Link = { kind: LinkKind; url: string };

export type Profile = {
  logo?: string;
  cover?: string;
  gallery?: string[];
  about?: string;
  location?: string;
  links?: Link[];
};

export const GALLERY_MAX = 3;
export const ABOUT_MAX = 1500;
export const LOCATION_MAX = 80;

/** Why a link is not acceptable, or null. Only https, and social links only to their own site. */
export function linkProblem(kind: LinkKind, raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return `${LINK_LABEL[kind]}: enter a full address starting with https://`;
  }
  if (url.protocol !== "https:") return `${LINK_LABEL[kind]}: the address must start with https://`;
  if (url.username || url.password) return `${LINK_LABEL[kind]}: the address must not contain a login`;
  if (raw.length > 300) return `${LINK_LABEL[kind]}: the address is too long`;
  if (kind === "website") return null;
  const host = url.hostname.toLowerCase();
  return LINK_HOSTS[kind].some((d) => host === d || host.endsWith(`.${d}`))
    ? null
    : `${LINK_LABEL[kind]}: the address must be on ${LINK_HOSTS[kind][0]}`;
}

/** Why a showcase is not acceptable, or null. */
export function profileProblem(p: unknown): string | null {
  if (typeof p !== "object" || p === null || Array.isArray(p)) return "The showcase is malformed";
  const q = p as Record<string, unknown>;
  const hash = (v: unknown) => typeof v === "string" && SHA256_HEX.test(v);
  if (q.logo !== undefined && !hash(q.logo)) return "The logo reference is malformed";
  if (q.cover !== undefined && !hash(q.cover)) return "The cover reference is malformed";
  if (q.gallery !== undefined) {
    if (!Array.isArray(q.gallery) || q.gallery.length > GALLERY_MAX || !q.gallery.every(hash)) {
      return `The gallery holds up to ${GALLERY_MAX} pictures`;
    }
  }
  if (q.about !== undefined && (typeof q.about !== "string" || q.about.length > ABOUT_MAX)) {
    return `The about text is up to ${ABOUT_MAX} characters`;
  }
  if (q.location !== undefined && (typeof q.location !== "string" || q.location.length > LOCATION_MAX)) {
    return `The location is up to ${LOCATION_MAX} characters`;
  }
  if (q.links !== undefined) {
    if (!Array.isArray(q.links) || q.links.length > LINK_KINDS.length) return "Too many links";
    const seen = new Set<string>();
    for (const l of q.links as unknown[]) {
      const link = l as Partial<Link>;
      if (typeof l !== "object" || l === null || !LINK_KINDS.includes(link.kind as LinkKind) || typeof link.url !== "string") {
        return "A link is malformed";
      }
      if (seen.has(link.kind!)) return `Only one ${LINK_LABEL[link.kind!]} link`;
      seen.add(link.kind!);
      const bad = linkProblem(link.kind!, link.url);
      if (bad) return bad;
    }
  }
  return null;
}

/** The image type of some bytes, from their first bytes, or null if they are not a supported image. */
export function imageType(bytes: Uint8Array): "image/png" | "image/jpeg" | "image/webp" | "image/gif" | null {
  const starts = (...sig: number[]) => sig.every((v, i) => bytes[i] === v);
  if (starts(0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (starts(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return "image/webp";
  }
  return null;
}

/** Largest showcase picture the app will display, in bytes and in pixels per side. */
export const SHOWN_IMAGE_MAX_BYTES = 2_000_000;
export const SHOWN_IMAGE_MAX_SIDE = 8192;

/**
 * True if a stored picture is too big to show. The app resizes pictures before
 * upload, but anyone can upload their own: a small file can still declare huge
 * dimensions and stall a visitor's browser while it decodes.
 */
export function imageTooLarge(bytes: Uint8Array): boolean {
  if (bytes.length > SHOWN_IMAGE_MAX_BYTES) return true;
  const type = imageType(bytes);
  const be32 = (i: number) => ((bytes[i]! << 24) | (bytes[i + 1]! << 16) | (bytes[i + 2]! << 8) | bytes[i + 3]!) >>> 0;
  const le16 = (i: number) => bytes[i]! | (bytes[i + 1]! << 8);
  if (type === "image/png" && bytes.length >= 24) {
    return be32(16) > SHOWN_IMAGE_MAX_SIDE || be32(20) > SHOWN_IMAGE_MAX_SIDE;
  }
  if (type === "image/gif" && bytes.length >= 10) {
    return le16(6) > SHOWN_IMAGE_MAX_SIDE || le16(8) > SHOWN_IMAGE_MAX_SIDE;
  }
  return false;
}

/** Up to two letters for a business with no logo. */
export function initials(name: string): string {
  const words = name.replace(/\(demo\)/i, "").trim().split(/\s+/).filter(Boolean);
  return (words.length > 1 ? words[0]![0]! + words[1]![0]! : (words[0] ?? "?").slice(0, 2)).toUpperCase();
}
