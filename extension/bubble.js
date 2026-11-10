/* The camera inside the bubble frame. Needs the camera allowed for the extension once (the popup's Allow button). */
const video = document.querySelector('[data-bubble-video]')
const note = document.querySelector('[data-bubble-note]')
document.body.dataset.mirror = new URLSearchParams(location.search).get('mirror') === '0' ? '0' : '1'
navigator.mediaDevices.getUserMedia({ video: { width: 480, height: 480, facingMode: 'user' }, audio: false }).then(
  (stream) => { video.srcObject = stream },
  () => {
    note.textContent = 'Allow the camera in the FormRec popup'
    note.hidden = false
  },
)
