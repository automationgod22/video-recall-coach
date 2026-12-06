const form = document.getElementById('login');
const input = document.getElementById('token');
const error = document.getElementById('login-error');

input.focus();

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  error.hidden = true;
  const button = form.querySelector('button');
  button.disabled = true;
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ token: input.value }),
    });
    if (res.ok) {
      location.replace('/');
      return;
    }
    let message = 'Sign-in failed.';
    try {
      const data = await res.json();
      if (data && data.error && data.error.message) message = data.error.message;
    } catch {
      // Keep the generic message.
    }
    error.textContent = message;
    error.hidden = false;
    input.select();
  } catch {
    error.textContent = 'Cannot reach the app. Is it still running?';
    error.hidden = false;
  } finally {
    button.disabled = false;
  }
});
