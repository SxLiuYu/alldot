/**
 * src/hands/hand.ts —— 兼容入口（手壳在 shell.ts，派生名单在 registry.ts）。
 *
 * 只手文件和测试仍 import 这里；内部手文件改为直接 import shell.ts，
 * 避免 hand.ts → registry.ts → 手文件 → hand.ts 的求值环。
 */

export * from "./shell.ts";
export { DOT_HAND_TOOL_NAMES } from "./registry.ts";
