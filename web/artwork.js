// Load offscreen so a failed or late image never occupies the next song's slot.
export function createCover(slot) {
  if (new URLSearchParams(location.search).get('rotate') === '0') slot.dataset.rotate = 'false';
  let address, current;
  return function updateCover(row) {
    const next = /^\/api\/v1\/artwork\/[\w-]{1,128}$/.test(row?.coverUrl) ? row.coverUrl : null;
    if (next === address) return;
    address = next;
    current = null;
    slot.hidden = true;
    slot.replaceChildren();
    if (!next) return;
    const image = new Image();
    current = image;
    image.alt = row.title ? '《' + row.title + '》封面' : '歌曲封面';
    image.draggable = false;
    image.src = next;
    image.decode().then(() => {
      if (current !== image) return;
      slot.replaceChildren(image);
      slot.hidden = false;
    }, () => {
      if (current === image) current = null;
    });
  };
}
