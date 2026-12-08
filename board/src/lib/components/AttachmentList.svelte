<script lang="ts">
	// Files attached to a sent message, read back from the board: an image shows as a thumbnail that
	// opens in full in a window over the page, as a text or Markdown file opens there to read; a video
	// plays in place, and its 放大 key plays it on in that window, large; a PDF opens in a tab of its
	// own, in the browser's viewer; any other file is a download link. A file no longer on the host
	// (the upload directory may be cleared) shows its path.
	import FileIcon from '@lucide/svelte/icons/file';
	import FileTextIcon from '@lucide/svelte/icons/file-text';
	import Maximize2Icon from '@lucide/svelte/icons/maximize-2';
	import { attachmentKind, attachmentUrl, fileName, uploadedName } from '#lib/board/attachments.ts';
	import { openOwn } from '#lib/board/link-open.ts';
	import AttachmentPreview from './AttachmentPreview.svelte';

	let { paths }: { paths: string[] } = $props();

	/** Paths whose file could not be read back. */
	let gone = $state<Record<string, boolean>>({});
	let preview = $state<AttachmentPreview>();

	/** Whether the board still has the file; a failed request counts as still there. */
	async function present(path: string): Promise<boolean> {
		const response = await fetch(attachmentUrl(path), { method: 'HEAD', cache: 'no-store' }).catch(() => null);
		return response?.status !== 404;
	}

	// An image or video says so itself when it cannot load; any other file is asked about when shown.
	// An image or a PDF is asked about again when opened, and any file when downloaded, as it may have
	// gone since; a text file's preview finds that out by reading it.
	$effect(() => {
		for (const path of paths) {
			const kind = attachmentKind(path);
			if (kind !== 'image' && kind !== 'video') void present(path).then((there) => (gone[path] = !there));
		}
	});

	// Saved as a file by a link of its own: an image or PDF the board serves for showing would open
	// in the page instead. It is saved under the name it was uploaded as.
	async function download(event: MouseEvent, path: string) {
		event.preventDefault();
		if (!(await present(path))) {
			gone[path] = true;
			return;
		}
		const link = document.createElement('a');
		link.href = attachmentUrl(path);
		link.download = uploadedName(path);
		link.click();
	}

	/** Counts the images opened, so an answer that comes after a later click opens nothing. */
	let opening = 0;

	// A thumbnail already loaded would still show from the page's copy after the file is gone.
	async function openImage(path: string) {
		const ticket = ++opening;
		if (!(await present(path))) gone[path] = true;
		else if (ticket === opening) preview?.show(path);
	}

	/** The videos in the list, by path. */
	const clips: Record<string, HTMLVideoElement> = {};

	// The one in the list stops; the window's carries on from where it was.
	function openVideo(path: string) {
		const clip = clips[path];
		clip?.pause();
		preview?.show(path, { at: clip?.currentTime ?? 0 });
	}

	async function openTab(event: MouseEvent, path: string) {
		event.preventDefault();
		// Taken before the wait: the event has no target after it.
		const link = event.currentTarget as Element;
		if (await present(path)) openOwn(attachmentUrl(path), { from: link });
		else gone[path] = true;
	}
</script>

{#if paths.length}
	<ul class="attached" aria-label="附件">
		{#each paths as path (path)}
			{@const kind = attachmentKind(path)}
			<li title={path}>
				{#if gone[path]}
					<span class="gone">檔案已不在：{path}</span>
				{:else if kind === 'image'}
					<button class="thumb" aria-label="預覽 {fileName(path)}" onclick={() => openImage(path)}>
						<img src={attachmentUrl(path)} alt={fileName(path)} loading="lazy" onerror={() => (gone[path] = true)} />
					</button>
				{:else if kind === 'video'}
					<!-- svelte-ignore a11y_media_has_caption -->
					<div class="clip">
						<video bind:this={clips[path]} src={attachmentUrl(path)} controls preload="metadata" onerror={() => (gone[path] = true)}></video>
						<button class="enlarge" aria-label="放大 {fileName(path)}" title="放大" onclick={() => openVideo(path)}><Maximize2Icon size="1.2em" /></button>
					</div>
				{:else if kind === 'pdf'}
					<a class="file" href={attachmentUrl(path)} target="_blank" rel="noopener" onclick={(event) => openTab(event, path)}><FileTextIcon size="1.1em" />{fileName(path)}</a>
				{:else if kind === 'markdown' || kind === 'text'}
					<button class="file text" onclick={() => preview?.show(path)}><FileTextIcon size="1.1em" />{fileName(path)}</button>
				{:else}
					<a class="file" href={attachmentUrl(path)} download={uploadedName(path)} onclick={(event) => download(event, path)}><FileIcon size="1.1em" />{fileName(path)}</a>
				{/if}
			</li>
		{/each}
	</ul>
	<AttachmentPreview bind:this={preview} ondownload={download} ongone={(path) => (gone[path] = true)} />
{/if}

<style>
	.attached {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
		margin: 0.3rem 0 0;
		padding: 0;
		list-style: none;
	}
	img,
	video {
		display: block;
		max-width: min(16rem, 100%);
		max-height: 12rem;
		border: 1px solid var(--line);
		border-radius: var(--radius);
		background: var(--surface);
	}
	/* A file that opens in the window reads as a link, like the others. */
	button {
		padding: 0;
		border: 0;
		background: none;
		color: LinkText;
		font: inherit;
		text-align: left;
		cursor: pointer;
	}
	/* 放大 sits on the video's top corner, clear of its controls along the bottom. */
	.clip {
		position: relative;
		width: fit-content;
		max-width: 100%;
	}
	/* Its width set without a percentage, so the box around it is no wider than the video. */
	.clip video {
		max-width: 16rem;
	}
	.enlarge {
		position: absolute;
		top: 0.25rem;
		right: 0.25rem;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 2.75rem;
		height: 2.75rem;
		border: 1px solid var(--line);
		border-radius: var(--radius);
		background: var(--surface);
		color: var(--text);
		text-align: center;
	}
	.file {
		display: inline-flex;
		align-items: center;
		gap: 0.3rem;
		overflow-wrap: anywhere;
	}
	/* A long name wraps; the icon keeps its size. */
	.file :global(svg) {
		flex: none;
	}
	.gone {
		font-size: max(0.8rem, var(--min-font, 0px));
		color: var(--muted);
		overflow-wrap: anywhere;
	}
</style>
