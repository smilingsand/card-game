// Shared Guandan core source.
/**
 * 机器人仅在界面层等待；该等待不参与规则状态、事件流或存档。
 * 使用公开动作数量生成稳定的短暂变化，避免同类动作每次都显得瞬间完成。
 */
export function botThinkDelayMs(publicActionCount: number): number {
  return 800 + (publicActionCount % 4) * 180;
}

/**
 * 一局的最后一手打出后停多久再发下一局：让大家看清最后的牌和手里剩的牌。
 * 单人由界面计时，多人由服务端计时；同样不参与规则状态、事件流或存档。
 */
export const ROUND_END_PAUSE_MS = 2_500;
