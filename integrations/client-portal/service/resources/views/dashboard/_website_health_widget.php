<?php
/**
 * Dashboard widget: Website Health (partial).
 * Included from dashboard/index.php. Expects $websiteHealth = the `data`
 * of AnalyzerApiClient::widget() (built by the Analyzer's
 * ReportPresenter::widget), or null when the Analyzer is unreachable.
 *
 * States:
 *  - not_activated: "Get a report on your current website standing" + button
 *    that activates the widget (POST, CSRF-protected).
 *  - no_report:     activated, no check yet -> link to run the first check.
 *  - ready:         grade, points, top problem, Website Watch recommendation.
 *
 * Security: all values escaped; the only form carries the _token field.
 *
 * @var array|null $websiteHealth
 * @var string     $csrfToken
 */
$wh = $websiteHealth ?? null;
$esc = static fn($v): string => htmlspecialchars((string)($v ?? ''), ENT_QUOTES, 'UTF-8');
?>
<link rel="stylesheet" href="/css/website-health.css">
<div class="card wh-widget">
    <div class="card-body">
        <h3><i class="fas fa-heartbeat"></i> Website Health</h3>

        <?php if ($wh === null): ?>
            <p class="wh-muted">Website Health is not available right now.</p>

        <?php elseif ($wh['state'] === 'not_activated'): ?>
            <p class="wh-widget-headline"><?= $esc($wh['headline']) ?></p>
            <p class="wh-muted"><?= $esc($wh['body']) ?></p>
            <form method="post" action="/website-health/activate">
                <input type="hidden" name="_token" value="<?= $esc($csrfToken ?? '') ?>">
                <button type="submit" class="btn btn-primary"><?= $esc($wh['button']) ?></button>
            </form>

        <?php elseif ($wh['state'] === 'no_report'): ?>
            <p class="wh-widget-headline"><?= $esc($wh['headline']) ?></p>
            <p class="wh-muted"><?= $esc($wh['body']) ?></p>
            <a href="/website-health" class="btn btn-primary"><?= $esc($wh['button']) ?></a>

        <?php else: ?>
            <div class="wh-widget-grade">
                <span class="wh-grade wh-grade-small wh-grade-<?= $esc(strtolower(preg_replace('/[^A-Za-z]/', '', (string)$wh['grade']))) ?>"><?= $esc($wh['grade']) ?></span>
                <div>
                    <strong><?= (int)$wh['points'] ?></strong> of <?= (int)$wh['max_points'] ?> points
                    <p class="wh-muted"><?= $esc($wh['grade_meaning']) ?></p>
                </div>
            </div>
            <?php if ((int)$wh['fix_now'] + (int)$wh['important'] > 0): ?>
                <p>
                    <?php if ((int)$wh['fix_now'] > 0): ?><span class="badge badge-danger"><?= (int)$wh['fix_now'] ?> fix now</span><?php endif; ?>
                    <?php if ((int)$wh['important'] > 0): ?><span class="badge badge-warning"><?= (int)$wh['important'] ?> important</span><?php endif; ?>
                </p>
            <?php endif; ?>
            <?php if (!empty($wh['top_problem'])): ?>
                <p><strong>First thing to fix:</strong> <?= $esc($wh['top_problem']['label']) ?><br>
                <span class="wh-muted"><?= $esc($wh['top_problem']['hint']) ?></span></p>
            <?php endif; ?>
            <?php if (!empty($wh['watch']['recommended'])): ?>
                <p class="wh-recommend"><i class="fas fa-lightbulb" aria-hidden="true"></i> Turn on Website Watch so we can tell you if your site goes down or is changed.</p>
            <?php endif; ?>
            <a href="/website-health" class="btn btn-primary"><?= $esc($wh['button']) ?></a>
        <?php endif; ?>
    </div>
</div>
