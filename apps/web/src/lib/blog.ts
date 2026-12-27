export type BlogRights = {byline: string; write: boolean; comment: boolean; moderate: boolean; manage: boolean};
export type Post = {
  id: string; parentId: string | null; title: string; body: string; byline: string; date: string;
  slug: string | null; hasBanner: boolean; slot: number | null; status: string;
  summary?: string; alt?: string; preview?: string; workspace?: string; note?: string;
};
export type Studio = {rights: BlogRights; authors: {name: string; principal: string; role: string; enabled: boolean}[]; posts: Post[]; more: boolean};
export const link = (post: Post) => "/blog/" + (post.slug ?? post.parentId ?? post.id);
export const banner = (post: Post) => post.hasBanner ? "/blog/" + post.id + "/banner.jpg" : "/og-q-kuber.png";
export const dateLabel = (date: string) => new Date(date).toLocaleDateString("en-GB", {day:"numeric", month:"short", year:"numeric", timeZone:"UTC"});
export function excerpt(body: string) {
  const text = body.replace(/\s+/g, " ").trim();
  return text.length > 155 ? text.slice(0, 154).replace(/\s+\S*$/, "") + "…" : text;
}
export const postId = (slug: string) => slug.match(/(?:^|-)([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/)?.[1];
