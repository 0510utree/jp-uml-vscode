'use strict';
// 同梱した Lucide のアイコンを、名前（"fa:user"・"lucide:house"・"house" など）から引く
function makeIconLookup(data, candidates) {
  return (name) => {
    for (const c of candidates(name)) {
      const k = Object.prototype.hasOwnProperty.call(data.aliases, c) ? data.aliases[c] : c;
      if (Object.prototype.hasOwnProperty.call(data.icons, k)) return data.icons[k];
    }
    return null;
  };
}
module.exports = { makeIconLookup };
