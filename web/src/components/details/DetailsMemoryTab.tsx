import { MemoryTab } from "../Memory";
import type { Bot } from "../../lib/types";

export function DetailsMemoryTab({ bot }: { bot: Bot }) {
  return <MemoryTab bot={bot} />;
}
