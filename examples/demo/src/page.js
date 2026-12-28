// Shows what the API answers, always as text and never as HTML.
const find = (selector) => document.querySelector(selector);

async function ask(path, options) {
  const reply = await fetch(path, options);
  const answer = await reply.json().catch(() => ({}));
  if (!reply.ok) throw new Error(answer.error ?? 'the demo is away, so try again later');
  return answer;
}

const status = find('#votes-status'), buttons = [...document.querySelectorAll('[data-choice]')];

function showVotes(votes) {
  const most = Math.max(1, ...Object.values(votes));
  for (const button of buttons) {
    const count = votes[button.dataset.choice];
    button.querySelector('b').textContent = count.toLocaleString();
    button.querySelector('i').style.transform = `scaleX(${count / most})`;
  }
}

const failed = (error) => { status.textContent = `That didn't work: ${error.message}.`; };

for (const button of buttons) {
  button.addEventListener('click', () => ask(`/api/votes/${button.dataset.choice}`, { method: 'POST' }).then((votes) => {
    showVotes(votes);
    status.textContent = 'Counted.';
  }).catch(failed));
}

find('#words').addEventListener('submit', async (event) => {
  event.preventDefault();
  const answer = find('#words-answer');
  try {
    answer.textContent = JSON.stringify(await ask(`/api/words?text=${encodeURIComponent(find('#text').value)}`));
  } catch (error) {
    answer.textContent = `That didn't work: ${error.message}.`;
  }
  answer.hidden = false;
});

ask('/api/votes').then(showVotes).catch(failed);
ask('/api/visit').then((visit) => {
  for (const place of document.querySelectorAll('[data-visit]')) place.textContent = visit[place.dataset.visit] ?? 'unknown';
}).catch(() => {});
