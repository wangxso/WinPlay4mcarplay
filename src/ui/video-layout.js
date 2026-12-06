(function (scope) {
  function renderSize(frameWidth, frameHeight, viewport) {
    const testWidth = viewport?.stretchVideo ? viewport.renderWidth : undefined
    const testHeight = viewport?.stretchVideo ? viewport.renderHeight : undefined
    if (Number.isInteger(testWidth) && testWidth > 0 && Number.isInteger(testHeight) && testHeight > 0) {
      return {
        width: testWidth,
        height: testHeight,
        stretched: testWidth !== frameWidth || testHeight !== frameHeight
      }
    }
    return { width: frameWidth, height: frameHeight, stretched: false }
  }

  const api = { renderSize }
  if (typeof module !== 'undefined') module.exports = api
  else scope.WinPlayVideoLayout = api
})(globalThis)
