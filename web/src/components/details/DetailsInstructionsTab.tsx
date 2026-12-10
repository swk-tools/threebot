import { InstructionsTab } from "../Instructions";
import type { Bot } from "../../lib/types";

export function DetailsInstructionsTab({ bot }: { bot: Bot }) {
  return <InstructionsTab bot={bot} />;
}
