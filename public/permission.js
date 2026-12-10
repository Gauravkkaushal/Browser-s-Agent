const grantBtn = document.getElementById('grantBtn');
const statusBox = document.getElementById('statusBox');
const iconWrap = document.getElementById('iconWrap');

async function requestMic() {
  grantBtn.disabled = true;
  grantBtn.innerText = 'Requesting permission...';
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    // Stop audio tracks immediately
    stream.getTracks().forEach(t => t.stop());

    iconWrap.innerText = '✅';
    iconWrap.style.background = 'rgba(34, 197, 94, 0.2)';
    iconWrap.style.borderColor = 'rgba(34, 197, 94, 0.4)';
    grantBtn.style.display = 'none';

    statusBox.className = 'status success';
    statusBox.innerHTML = '<strong>Success!</strong> Microphone permission granted. This tab will close in 2 seconds, or you can switch back to the extension popup.';

    setTimeout(() => {
      window.close();
    }, 2200);
  } catch (err) {
    grantBtn.disabled = false;
    grantBtn.innerText = 'Try Again';
    statusBox.className = 'status error';
    statusBox.innerHTML = '<strong>Permission Denied or Blocked.</strong><br/>Please click the camera/mic icon in Chrome\'s address bar above to allow access, then click Try Again.';
  }
}

grantBtn.addEventListener('click', requestMic);

// Auto-trigger on page load if allowed
window.addEventListener('load', () => {
  // Small timeout to allow render
  setTimeout(() => {
    navigator.mediaDevices.getUserMedia({ audio: true })
      .then((stream) => {
        stream.getTracks().forEach(t => t.stop());
        iconWrap.innerText = '✅';
        grantBtn.style.display = 'none';
        statusBox.className = 'status success';
        statusBox.innerHTML = '<strong>Microphone is already allowed!</strong> You can now use voice commands in NetraShield.';
        setTimeout(() => window.close(), 1800);
      })
      .catch(() => {
        // Needs user gesture or click
      });
  }, 300);
});
