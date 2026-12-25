import {
  DEFAULT_TABLE_STRATEGY,
  isTableStrategyId,
  TABLE_STRATEGY_IDS,
  type TableStrategyId
} from "@card-game/guandan-core";

/** 选择机器人策略；选项由核心包登记，第一个是最新的。 */
export function StrategySelect({
  value,
  onChange,
  disabled = false,
  title = "机器人和“提示”使用的策略，随时可以切换"
}: {
  readonly value: TableStrategyId;
  readonly onChange: (strategy: TableStrategyId) => void;
  readonly disabled?: boolean;
  readonly title?: string;
}) {
  return (
    <label className="strategy-select" title={title}>
      策略：
      <select
        aria-label="机器人策略"
        value={value}
        disabled={disabled}
        onChange={(event) => {
          if (isTableStrategyId(event.target.value)) onChange(event.target.value);
        }}
      >
        {TABLE_STRATEGY_IDS.map((id) => (
          <option key={id} value={id}>
            {id === DEFAULT_TABLE_STRATEGY ? `${id}（最新）` : id}
          </option>
        ))}
      </select>
    </label>
  );
}
