import NewsFeed from "@/components/NewsFeed";
import { getFeedArticles } from "@/lib/news-store";

export default function HomePage() {
  const articles = getFeedArticles();
  return <NewsFeed articles={articles} />;
}
