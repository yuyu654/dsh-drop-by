import {
  SEARCH_TAGS,
  agreementItemsForUi,
  channelItemsForUi,
  explorationItemsForUi,
  hiddenItemsForSearch,
  listForUi,
} from './settings.js';
import { presetsForUi } from './presets.js';

export function configView(cfg) {
  return {
    groups: listForUi(cfg),
    presets: presetsForUi(cfg),
    explorationItems: explorationItemsForUi(cfg),
    channelItems: channelItemsForUi(cfg),
    agreementItems: agreementItemsForUi(cfg),
    hiddenItems: hiddenItemsForSearch(cfg),
    searchTags: SEARCH_TAGS,
  };
}
