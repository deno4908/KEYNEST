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
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        const message = body.code === 'IP_BANNED'
          ? 'Kết nối xác minh Studio đang bị chặn IP. Kiểm tra danh sách IP bị chặn trong trung tâm bảo mật KEYNEST.'
          : response.status === 429 ? 'Đang có quá nhiều lượt xác minh. Chờ một lát rồi bấm xác minh lại với KEYNEST.'
          : response.status >= 500 ? 'Máy chủ chưa xác minh được quyền truy cập. Vui lòng thử lại sau.'
          : 'Quyền truy cập đã hết hạn, đã được dùng hoặc phiên admin không còn hiệu lực. Bấm xác minh với KEYNEST để lấy liên kết mới.';
        throw new Error(message);
      }
      window.location.replace('/');
    })
    .catch(error => {
      status.className = '';
      status.textContent = error instanceof TypeError
        ? 'Không kết nối được máy chủ xác minh. Kiểm tra kết nối rồi xác minh lại với KEYNEST.'
        : error.message;
      button.removeAttribute('aria-disabled');
    });
} else status.textContent = 'Phiên Studio chưa được xác minh hoặc đã hết hạn sau 15 phút. Bấm xác minh với KEYNEST để tiếp tục.';
