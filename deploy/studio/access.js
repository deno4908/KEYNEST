const status = document.querySelector('#status');
const button = document.querySelector('#enter');
const grant = new URLSearchParams(window.location.hash.slice(1)).get('grant');
// Keep the single-use capability out of browser history and referrers.
window.history.replaceState(null, '', window.location.pathname);
if (grant) {
  status.textContent = 'Đang xác minh quyền quản trị…';
  status.className = 'loading';
  button.setAttribute('aria-disabled', 'true');
  fetch('/_keynest/exchange', { method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-App-Request': 'keynest-studio' },
    body: JSON.stringify({ grant }) })
    .then(async response => {
      if (!response.ok) throw new Error();
      window.location.replace('/');
    })
    .catch(() => {
      status.className = '';
      status.textContent = 'Quyền truy cập đã hết hạn hoặc chưa xác minh được. Vui lòng xác minh lại với KEYNEST.';
      button.removeAttribute('aria-disabled');
    });
}
