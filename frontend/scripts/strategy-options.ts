/** 命令行参数 `--名称=值`。单独成文件，供打包后的子进程使用（不牵连打包工具）。 */
export function readOptions(argv: readonly string[]) {
  const options = Object.fromEntries(
    argv.flatMap((part) => {
      const match = /^--([^=]+)=(.*)$/.exec(part);
      return match ? [[match[1], match[2]] as const] : [];
    })
  );
  return {
    text: (name: string, fallback: string) => options[name] ?? fallback,
    integer(name: string, fallback: number, minimum: number) {
      const value = Number(options[name] ?? fallback);
      if (!Number.isInteger(value) || value < minimum)
        throw new Error(`--${name} 必须是不小于 ${minimum} 的整数`);
      return value;
    }
  };
}
