import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import LatestArticles from './LatestArticles';
import { LanguageProvider } from '../i18n/LanguageContext';
import sampleFixture from '../lib/__fixtures__/europePmcSample.json';
import { runLearningAi } from '../lib/learningAi';

vi.mock('../lib/learningAi', () => ({
  runLearningAi: vi.fn(),
}));

const runLearningAiMock = vi.mocked(runLearningAi);

function stubArticlesFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(JSON.stringify(sampleFixture), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    ),
  );
}

vi.mock('../context/AuthContext', () => ({
  useAuth: () => ({ user: null }),
}));

vi.mock('../hooks/useSyncedSettings', () => ({
  getStoredKey: () => '',
}));

function renderLatest() {
  return render(
    <LanguageProvider>
      <LatestArticles />
    </LanguageProvider>,
  );
}

describe('LatestArticles (#384)', () => {
  beforeEach(() => {
    localStorage.clear();
    runLearningAiMock.mockReset();
    vi.unstubAllGlobals();
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      value: vi.fn(),
      configurable: true,
      writable: true,
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders deduplicated articles, EN labels, DOI/PMID, and excludes retracted items (guest)', async () => {
    const fetchMock = vi.fn<
      (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    >(
      async () =>
        new Response(JSON.stringify(sampleFixture), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    renderLatest();

    expect(
      await screen.findByText(
        'Cognitive behavioral therapy for panic disorder: a randomized controlled trial',
      ),
    ).toBeTruthy();
    expect(
      screen.getByText(/2 retracted articles were excluded for accuracy/i),
    ).toBeTruthy();
    expect(
      screen.queryByText(/Unverified biomarker claim for acute panic episodes/i),
    ).toBeNull();
    expect(
      screen.queryByText(/Duplicate masked retraction study/i),
    ).toBeNull();
    expect(
      screen.getByText(/DOI: 10\.1000\/panic\.2026\.001/),
    ).toBeTruthy();
    expect(
      screen.getByText(/Correction published — check original source/),
    ).toBeTruthy();
    // Only the search API is called — never full-text scraping.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain(
      'https://www.ebi.ac.uk/europepmc/webservices/rest/search?',
    );
  });

  it('renders Bengali integrity and retracted-excluded labels when language is bn', async () => {
    localStorage.setItem('psw_language', 'bn');
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify(sampleFixture), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      ),
    );

    renderLatest();

    expect(
      await screen.findByText(/২টি প্রত্যাহার করা প্রবন্ধ বাদ দেওয়া হয়েছে/),
    ).toBeTruthy();
    expect(
      screen.getByText(/সংশোধনী প্রকাশিত হয়েছে — মূল উৎস যাচাই করুন/),
    ).toBeTruthy();
  });

  it('passes citation provenance metadata into ArticleReader', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify(sampleFixture), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      ),
    );

    renderLatest();
    const readBtn = await screen.findByRole('button', {
      name: /Read here: Longitudinal follow-up of generalized anxiety/i,
    });
    fireEvent.click(readBtn);
    expect(await screen.findByText(/About this article/)).toBeTruthy();
    fireEvent.click(
      screen.getByRole('button', { name: /About this article/ }),
    );
    expect(await screen.findByText(/DOI: 10\.1000\/panic\.2026\.008/)).toBeTruthy();
    expect(
      screen.getByText(/Correction published — check original source\./),
    ).toBeTruthy();
  });

  it('stays calm and shows no fake articles when offline/failing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('offline');
      }),
    );

    renderLatest();
    expect(
      await screen.findByText(/Latest articles could not be loaded right now/i),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: /Try again/i })).toBeTruthy();
    expect(screen.queryByRole('link', { name: /Original article/i })).toBeNull();
  });

  it('makes a per-card Bangla summary with AI disclosure, keeps date/source/original, and caches by article id (#129)', async () => {
    localStorage.setItem('psw_language', 'bn');
    stubArticlesFetch();
    runLearningAiMock.mockResolvedValue({
      text: 'গবেষণায় দেখা গেছে, কাঠামোবদ্ধ থেরাপি প্যানিকের তীব্রতা কমিয়েছে।',
      model: { label: 'Test Model' },
      attempts: [],
      usedOffline: false,
      truncatedInput: false,
    } as Awaited<ReturnType<typeof runLearningAi>>);

    const { unmount } = renderLatest();
    const bnButtons = await screen.findAllByRole('button', {
      name: /বাংলা সংক্ষেপ:/,
    });
    expect(bnButtons.length).toBeGreaterThan(0);
    fireEvent.click(bnButtons[0]);

    expect(
      await screen.findByText(/গবেষণায় দেখা গেছে, কাঠামোবদ্ধ থেরাপি/),
    ).toBeTruthy();
    // AI disclosure, with the model named.
    expect(screen.getByText(/AI-তৈরি/)).toBeTruthy();
    expect(screen.getByText(/Test Model/)).toBeTruthy();
    expect(
      screen.getByText(/ব্যক্তিগত চিকিৎসা পরামর্শ ভাববেন না/),
    ).toBeTruthy();
    // Date, source journal and the original link stay visible.
    expect(screen.getAllByText(/Journal of Anxiety Disorders/).length).toBeGreaterThan(0);
    expect(
      screen.getAllByRole('link', { name: /মূল প্রবন্ধটি পড়ুন/ }).length,
    ).toBeGreaterThan(0);
    // English summary is still there beside the Bangla one.
    expect(
      screen.getAllByText(/panic severity over 12 weeks/).length,
    ).toBeGreaterThan(0);
    // Reuses the learningAi BN summary path, abstract only.
    expect(runLearningAiMock).toHaveBeenCalledTimes(1);
    expect(runLearningAiMock.mock.calls[0][0]).toMatchObject({
      kind: 'summary',
      outputLang: 'bn',
    });
    expect(runLearningAiMock.mock.calls[0][0].sourceText).toContain(
      'Panic disorder affects daily functioning',
    );
    // Cached by article id.
    const cached = JSON.parse(
      localStorage.getItem('psw_latest_articles_bn_v1') ?? '{}',
    ) as Record<string, { text: string }>;
    expect(Object.values(cached).map((e) => e.text)).toContain(
      'গবেষণায় দেখা গেছে, কাঠামোবদ্ধ থেরাপি প্যানিকের তীব্রতা কমিয়েছে।',
    );

    // A fresh mount shows the cached summary without another AI call.
    unmount();
    renderLatest();
    expect(
      await screen.findByText(/গবেষণায় দেখা গেছে, কাঠামোবদ্ধ থেরাপি/),
    ).toBeTruthy();
    expect(runLearningAiMock).toHaveBeenCalledTimes(1);
  });

  it('shows an honest error and keeps the English summary + original when Bangla AI fails (#129)', async () => {
    localStorage.setItem('psw_language', 'bn');
    stubArticlesFetch();
    runLearningAiMock.mockResolvedValue({
      text: '',
      model: { label: 'Offline' },
      attempts: [],
      usedOffline: true,
      truncatedInput: false,
    } as Awaited<ReturnType<typeof runLearningAi>>);

    renderLatest();
    const bnButtons = await screen.findAllByRole('button', {
      name: /বাংলা সংক্ষেপ:/,
    });
    fireEvent.click(bnButtons[0]);

    expect(
      await screen.findByText(/বাংলা সংক্ষেপ এখন তৈরি করা যায়নি/),
    ).toBeTruthy();
    expect(screen.getByText(/কিছু তৈরি করা হয়নি/)).toBeTruthy();
    // English fallback and original link remain; nothing cached.
    expect(
      screen.getAllByText(/panic severity over 12 weeks/).length,
    ).toBeGreaterThan(0);
    expect(
      screen.getAllByRole('link', { name: /মূল প্রবন্ধটি পড়ুন/ }).length,
    ).toBeGreaterThan(0);
    expect(localStorage.getItem('psw_latest_articles_bn_v1')).toBeNull();
  });

  it('hides the Bangla summary button in English UI mode (#129)', async () => {
    stubArticlesFetch();
    renderLatest();
    expect(
      await screen.findByText(
        'Cognitive behavioral therapy for panic disorder: a randomized controlled trial',
      ),
    ).toBeTruthy();
    expect(
      screen.queryByRole('button', { name: /বাংলা সংক্ষেপ:/ }),
    ).toBeNull();
    expect(runLearningAiMock).not.toHaveBeenCalled();
  });
});
