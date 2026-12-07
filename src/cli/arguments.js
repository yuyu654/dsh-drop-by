export const argv = process.argv.slice(2);
export const has = (f) => argv.includes(f);
export const valOf = (f) => {
  const i = argv.indexOf(f);
  return i >= 0 ? argv[i + 1] : undefined;
};

