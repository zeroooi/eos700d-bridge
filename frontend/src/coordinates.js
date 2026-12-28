export function imageLayout(container, image, frameWidth, frameHeight) {
  if (!container || !image || !frameWidth || !frameHeight) return null;
  const containerRect = container.getBoundingClientRect();
  const imageRect = image.getBoundingClientRect();
  const scale = Math.min(imageRect.width / frameWidth, imageRect.height / frameHeight);
  const contentWidth = frameWidth * scale;
  const contentHeight = frameHeight * scale;
  return {
    frameWidth, frameHeight, contentWidth, contentHeight,
    left: imageRect.left - containerRect.left + (imageRect.width - contentWidth) / 2,
    top: imageRect.top - containerRect.top + (imageRect.height - contentHeight) / 2,
    containerRect,
  };
}

export function pointInFrame(layout, clientX, clientY) {
  if (!layout) return null;
  const x = clientX - layout.containerRect.left - layout.left;
  const y = clientY - layout.containerRect.top - layout.top;
  if (x < 0 || y < 0 || x > layout.contentWidth || y > layout.contentHeight) return null;
  return {
    x: Math.max(0, Math.min(layout.frameWidth - 1, Math.round(x / layout.contentWidth * layout.frameWidth))),
    y: Math.max(0, Math.min(layout.frameHeight - 1, Math.round(y / layout.contentHeight * layout.frameHeight))),
  };
}

export function regionStyle(layout, region) {
  if (!layout || !region) return { display: 'none' };
  return {
    left: `${layout.left + region.x / layout.frameWidth * layout.contentWidth}px`,
    top: `${layout.top + region.y / layout.frameHeight * layout.contentHeight}px`,
    width: `${Math.max(1, region.width / layout.frameWidth * layout.contentWidth)}px`,
    height: `${Math.max(1, region.height / layout.frameHeight * layout.contentHeight)}px`,
  };
}
