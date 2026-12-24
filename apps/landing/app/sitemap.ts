import type { MetadataRoute } from "next";
import { posts } from "@/lib/posts";
import { site } from "@/lib/site";

export default function sitemap(): MetadataRoute.Sitemap {
  return [
    { url: site.url },
    { url: `${site.url}/docs` },
    { url: `${site.url}/docs/railway` },
    { url: `${site.url}/docs/api` },
    { url: `${site.url}/faq` },
    { url: `${site.url}/blog` },
    ...posts.map((post) => ({ url: `${site.url}/blog/${post.slug}`, lastModified: post.date })),
  ];
}
