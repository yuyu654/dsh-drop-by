import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_PATH } from '../settings/config.js';

export const channelFile = (name) => path.join(process.env.PG_CHAT_DATA_DIR || path.join(path.dirname(CONFIG_PATH), 'data'), name + '.json');

export function readChatData(name) {
  try { return JSON.parse(fs.readFileSync(channelFile(name), 'utf8')); } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

export function writeChatData(name, data) {
  const file = channelFile(name);
  const temp = file + '.' + process.pid + '.tmp';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(temp, JSON.stringify(data, null, 2) + '\n');
  fs.renameSync(temp, file);
}
