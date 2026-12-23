// The reading list in the reader's document picker (#201).
import './read-later.js';

const ReadLater = globalThis.KokoroReadLater;
const STATUS_LABELS = {
    queued: 'In the queue', saved: 'Saved for later',
    failed: 'Could not be read', done: 'Finished',
};

function button(label, name, onClick) {
    const element = document.createElement('button');
    element.type = 'button';
    element.className = 'nav-btn';
    element.textContent = label;
    element.dataset.action = label;
    element.setAttribute('aria-label', `${label}: ${name}`);
    element.addEventListener('click', onClick);
    return element;
}

function sourceLink(url) {
    try {
        const { protocol, host } = new URL(url);
        if (protocol !== 'https:' && protocol !== 'http:') return null;
        const link = document.createElement('a');
        link.href = url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = host;
        link.title = url;
        return link;
    } catch {
        return null;
    }
}

/**
 * @param {{ play: (id: string) => void, removed: (ids: string[]) => void }} handlers
 */
export function setUpReadLaterPanel({ play, removed }) {
    const storage = browser.storage.local;
    const byId = (id) => document.getElementById(id);
    const listElement = byId('readLaterList');
    if (!listElement) return null;
    let articles = [];

    async function run(action) {
        byId('readLaterStatus').textContent = '';
        try {
            await action();
        } catch (error) {
            byId('readLaterStatus').textContent =
                'The reading list could not be changed: ' + (error?.message || error);
        }
    }

    function removeWhere(matches) {
        return run(async () => {
            let ids = [];
            await ReadLater.changeList(storage, (list) => {
                ids = list.filter(matches).map((item) => item.id);
                return list.filter((item) => !matches(item));
            });
            removed(ids);
        });
    }

    function row(item, index) {
        const element = document.createElement('li');
        element.dataset.id = item.id;
        const title = document.createElement('div');
        title.className = 'read-later-title';
        title.textContent = item.title;
        const details = document.createElement('div');
        details.className = 'paste-note';
        const link = sourceLink(item.url);
        if (link) details.append(link, ' · ');
        details.append([
            'added ' + new Date(item.addedAt).toLocaleDateString(),
            `about ${ReadLater.minutes(item.characters)} min`,
            STATUS_LABELS[item.status],
        ].join(' · '));
        const actions = document.createElement('div');
        actions.className = 'paste-actions';
        const move = (step) => run(() => ReadLater.moveArticle(storage, item.id, step));
        const up = button('Up', item.title, () => move(-1));
        const down = button('Down', item.title, () => move(1));
        up.disabled = index === 0;
        down.disabled = index === articles.length - 1;
        const isQueued = item.status === 'queued';
        actions.append(
            button('Play', item.title, () => play(item.id)),
            button(isQueued ? 'Save for later' : 'Add to queue', item.title, () => run(() => (
                ReadLater.setStatus(storage, item.id, isQueued ? 'saved' : 'queued')))),
            up, down,
            button('Remove', item.title, () => removeWhere(({ id }) => id === item.id)),
        );
        element.append(title, details, actions);
        return element;
    }

    function render(list) {
        const focused = document.activeElement?.closest?.('#readLaterList [data-action]');
        const focusedId = focused?.closest('li').dataset.id;
        articles = list;
        listElement.replaceChildren(...list.map(row));
        byId('readLaterEmpty').hidden = list.length > 0;
        byId('readLaterControls').hidden = list.length === 0;
        byId('readLaterPlay').disabled = !list.some((item) => item.status === 'queued');
        byId('readLaterRemoveFinished').disabled = !list.some((item) => item.status === 'done');
        if (!focused) return;
        // Rebuilding the rows must not lose the place of a keyboard user.
        const sameRow = [...listElement.children].find((li) => li.dataset.id === focusedId);
        const target = [...(sameRow?.querySelectorAll('button') || [])].find((candidate) => (
            candidate.dataset.action === focused.dataset.action && !candidate.disabled));
        (target || sameRow?.querySelector('button') || byId('readLaterHeading')).focus();
    }

    async function exportList() {
        const texts = await Promise.all(articles.map(async ({ title, url, addedAt, status, id }) => ({
            title, url, addedAt: new Date(addedAt).toISOString(), status,
            text: (await ReadLater.readBlocks(storage, id) || [])
                .map((block) => block.content).join('\n\n'),
        })));
        const link = document.createElement('a');
        link.href = URL.createObjectURL(
            new Blob([JSON.stringify(texts, null, 2)], { type: 'application/json' }));
        link.download = 'Kokoro reading list.json';
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
    }

    byId('readLaterPlay').addEventListener('click', () => {
        const first = articles.find((item) => item.status === 'queued');
        if (first) play(first.id);
    });
    byId('readLaterExport').addEventListener('click', () => run(exportList));
    byId('readLaterRemoveFinished').addEventListener('click', () => (
        removeWhere((item) => item.status === 'done')));
    byId('readLaterClear').addEventListener('click', () => {
        if (window.confirm('Remove all articles from the reading list?')) void removeWhere(() => true);
    });

    const continueToNext = byId('readLaterContinue');
    const onFailure = byId('readLaterOnFailure');
    const saveSettings = () => run(() => storage.set({ [ReadLater.SETTINGS_KEY]: {
        continueToNext: continueToNext.checked, onFailure: onFailure.value,
    } }));
    continueToNext.addEventListener('change', saveSettings);
    onFailure.addEventListener('change', saveSettings);

    void run(async () => {
        const settings = await ReadLater.readSettings(storage);
        continueToNext.checked = settings.continueToNext === true;
        onFailure.value = settings.onFailure === 'skip' ? 'skip' : 'stop';
        render(await ReadLater.readList(storage));
        // The popup's "Open reading list" button opens this page with #list.
        if (window.location.hash === '#list') byId('readLaterHeading').scrollIntoView();
    });
    return { render };
}
