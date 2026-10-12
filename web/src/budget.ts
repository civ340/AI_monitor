import config from "@config";
import { dailyBudget } from "./logic/budget";

/** config.json 的 budget.dailyUsd；沒設或不合法＝null（功能關閉） */
export const DAILY_BUDGET: number | null = dailyBudget(config);
