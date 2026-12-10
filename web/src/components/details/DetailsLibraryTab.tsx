import { Library } from "../Library";
import type { Bot } from "../../lib/types";

export function DetailsLibraryTab({ bot }: { bot: Bot }) {
  return <Library bot={bot} />;
}
