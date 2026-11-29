import archiveData from "@/data/archive.json";
import newsData from "@/data/news.json";
import type { FeedArticle, NewsArticle } from "@/types/news";

export function estimateReadMinutes(
  article: Pick<NewsArticle, "summary" | "content" | "socialPulse">
): number {
  const fullText = [
    article.summary,
    ...(article.content || []),
    article.socialPulse?.summary || "",
  ].join(" ");
  const words = fullText.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.round(words / 180));
}

export function getFrontPageArticles(): NewsArticle[] {
  return (Array.isArray(newsData) ? newsData : []) as NewsArticle[];
}

export function getFeedArticles(): FeedArticle[] {
  return getFrontPageArticles().map((article) => {
    const { content: _content, highlights: _highlights, ...rest } = article;
    void _content;
    void _highlights;
    return {
      ...rest,
      socialPulse: rest.socialPulse
        ? {
            ...rest.socialPulse,
            viewpoints: rest.socialPulse.viewpoints.slice(0, 2),
          }
        : undefined,
      readMinutes: estimateReadMinutes(article),
    };
  });
}

export function getArchiveArticles(): NewsArticle[] {
  const frontIds = new Set(getFrontPageArticles().map((a) => a.id));
  const archive = (Array.isArray(archiveData) ? archiveData : []) as NewsArticle[];
  return archive.filter((a) => !frontIds.has(a.id));
}

export function getAllIndexedArticles(): NewsArticle[] {
  return [...getFrontPageArticles(), ...getArchiveArticles()];
}
