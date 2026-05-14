/**
 * Insight Engine Service
 *
 * Transforms raw stored data from `raw_data_pulls` into computed metrics,
 * inventory forecasts, and alert conditions.
 *
 * Functions:
 *  - computeDailyMetrics   — computes daily business metrics and upserts into `daily_metrics`
 *  - forecastInventoryDepletion — forecasts days of stock remaining per product
 *  - computeAlertConditions — evaluates alert thresholds and returns triggered conditions
 *
 * Requirements: 3.2, 3.3, 3.7, 6.1–6.4
 */

import { query } from '../lib/db';
import { DailyMetrics, InventoryForecast, AlertCondition } from '../types/index';

// ─── Internal Types ───────────────────────────────────────────────────────────

interface ShopifyOrder {
  id: string | number;
  total_price: string;
  customer?: {
    id: string | number;
    email?: string;
  };
  email?: string;
  created_at: string;
  line_items: ShopifyLineItem[];
}

interface ShopifyLineItem {
  product_id: string | number;
  title: string;
  quantity: number;
  price: string;
}

interface ShopifyProduct {
  id: string | number;
  title: string;
  variants: ShopifyVariant[];
}

interface ShopifyVariant {
  id: string | number;
  inventory_quantity: number;
}

interface ShopifyRawData {
  orders: ShopifyOrder[];
  products: ShopifyProduct[];
}

interface MetaInsight {
  spend: string;
  impressions?: string;
  actions?: unknown[];
}

interface MetaAdAccount {
  id: string;
  name: string;
  insights?: {
    data: MetaInsight[];
  };
}

interface MetaRawData {
  adAccounts: MetaAdAccount[];
}

interface RawDataPullRow {
  data: ShopifyRawData | MetaRawData;
  pulled_at: Date;
}

interface DailyMetricsRow {
  revenue: string | null;
  ad_spend: string | null;
  repeat_customer_percent: string | null;
}

// ─── computeDailyMetrics ──────────────────────────────────────────────────────

/**
 * Compute daily business metrics for a Business_Profile on a given date.
 *
 * Reads from `raw_data_pulls` for the given profile and date, computes all
 * metrics, and upserts the result into the `daily_metrics` table.
 *
 * Fields are set to null and added to `insufficientDataFields` when the
 * underlying data source has fewer than 1 day of data.
 *
 * @param businessProfileId - UUID of the Business_Profile
 * @param date              - The calendar date to compute metrics for
 * @returns DailyMetrics object with computed values (nulls where data is missing)
 *
 * Requirements: 3.2, 3.7
 */
export async function computeDailyMetrics(
  businessProfileId: string,
  date: Date,
): Promise<DailyMetrics> {
  const insufficientDataFields: string[] = [];

  // Build date range for the target date (midnight to midnight UTC)
  const dateStr = date.toISOString().slice(0, 10); // 'YYYY-MM-DD'
  const dayStart = new Date(`${dateStr}T00:00:00.000Z`);
  const dayEnd = new Date(`${dateStr}T23:59:59.999Z`);

  // ── 1. Fetch Shopify raw data for the target date ──────────────────────────
  const shopifyResult = await query<RawDataPullRow>(
    `SELECT data, pulled_at
     FROM raw_data_pulls
     WHERE business_profile_id = $1
       AND source = 'shopify'
       AND pulled_at >= $2
       AND pulled_at <= $3
     ORDER BY pulled_at DESC
     LIMIT 1`,
    [businessProfileId, dayStart, dayEnd],
  );

  let revenue: number | null = null;
  let orderCount: number | null = null;
  let bestSellingProduct: string | null = null;
  let repeatCustomerPercent: number | null = null;

  if (!shopifyResult.rows || shopifyResult.rows.length === 0) {
    // No Shopify data for this date
    insufficientDataFields.push('revenue', 'orderCount', 'bestSellingProduct', 'repeatCustomerPercent');
  } else {
    const shopifyData = shopifyResult.rows[0].data as ShopifyRawData;
    const orders: ShopifyOrder[] = shopifyData.orders ?? [];
    const products: ShopifyProduct[] = shopifyData.products ?? [];

    // Revenue = sum of total_price across all orders
    revenue = orders.reduce((sum, order) => sum + parseFloat(order.total_price || '0'), 0);

    // Order count
    orderCount = orders.length;

    // Best-selling product by revenue (match line_items to products)
    const productRevenue: Record<string, { title: string; revenue: number }> = {};
    for (const order of orders) {
      for (const item of order.line_items ?? []) {
        const productId = String(item.product_id);
        const itemRevenue = parseFloat(item.price || '0') * (item.quantity || 0);
        if (!productRevenue[productId]) {
          // Try to find the product title from the products list
          const product = products.find((p) => String(p.id) === productId);
          productRevenue[productId] = {
            title: product?.title ?? item.title ?? productId,
            revenue: 0,
          };
        }
        productRevenue[productId].revenue += itemRevenue;
      }
    }

    const productEntries = Object.values(productRevenue);
    if (productEntries.length > 0) {
      productEntries.sort((a, b) => b.revenue - a.revenue);
      bestSellingProduct = productEntries[0].title;
    }

    // Repeat customer % = (orders from customers with >1 order in last 7 days) / total orders * 100
    repeatCustomerPercent = await computeRepeatCustomerPercent(
      businessProfileId,
      date,
      orders,
    );
  }

  // ── 2. Fetch Meta Ads raw data for the target date ─────────────────────────
  const metaResult = await query<RawDataPullRow>(
    `SELECT data, pulled_at
     FROM raw_data_pulls
     WHERE business_profile_id = $1
       AND source = 'meta_ads'
       AND pulled_at >= $2
       AND pulled_at <= $3
     ORDER BY pulled_at DESC
     LIMIT 1`,
    [businessProfileId, dayStart, dayEnd],
  );

  let adSpend: number | null = null;

  if (!metaResult.rows || metaResult.rows.length === 0) {
    insufficientDataFields.push('adSpend');
  } else {
    const metaData = metaResult.rows[0].data as MetaRawData;
    const adAccounts: MetaAdAccount[] = metaData.adAccounts ?? [];

    // Sum spend across all ad accounts and their insights
    adSpend = 0;
    for (const account of adAccounts) {
      const insights = account.insights?.data ?? [];
      for (const insight of insights) {
        adSpend += parseFloat(insight.spend || '0');
      }
    }
  }

  // ── 3. Compute revenue change % vs prior day ───────────────────────────────
  let revenueChangePercent: number | null = null;

  if (revenue !== null) {
    // Look up yesterday's metrics from daily_metrics table
    const yesterday = new Date(dayStart);
    yesterday.setUTCDate(yesterday.getUTCDate() - 1);
    const yesterdayStr = yesterday.toISOString().slice(0, 10);

    const priorResult = await query<{ revenue: string | null }>(
      `SELECT revenue
       FROM daily_metrics
       WHERE business_profile_id = $1
         AND metric_date = $2`,
      [businessProfileId, yesterdayStr],
    );

    if (!priorResult.rows || priorResult.rows.length === 0 || priorResult.rows[0].revenue === null) {
      // No prior day data — also check raw_data_pulls for yesterday
      const priorDayStart = new Date(`${yesterdayStr}T00:00:00.000Z`);
      const priorDayEnd = new Date(`${yesterdayStr}T23:59:59.999Z`);

      const priorShopifyResult = await query<RawDataPullRow>(
        `SELECT data
         FROM raw_data_pulls
         WHERE business_profile_id = $1
           AND source = 'shopify'
           AND pulled_at >= $2
           AND pulled_at <= $3
         ORDER BY pulled_at DESC
         LIMIT 1`,
        [businessProfileId, priorDayStart, priorDayEnd],
      );

      if (!priorShopifyResult.rows || priorShopifyResult.rows.length === 0) {
        insufficientDataFields.push('revenueChangePercent');
      } else {
        const priorShopifyData = priorShopifyResult.rows[0].data as ShopifyRawData;
        const priorOrders: ShopifyOrder[] = priorShopifyData.orders ?? [];
        const priorRevenue = priorOrders.reduce(
          (sum, order) => sum + parseFloat(order.total_price || '0'),
          0,
        );

        if (priorRevenue === 0) {
          insufficientDataFields.push('revenueChangePercent');
        } else {
          revenueChangePercent = ((revenue - priorRevenue) / priorRevenue) * 100;
        }
      }
    } else {
      const priorRevenue = parseFloat(priorResult.rows[0].revenue!);
      if (priorRevenue === 0) {
        insufficientDataFields.push('revenueChangePercent');
      } else {
        revenueChangePercent = ((revenue - priorRevenue) / priorRevenue) * 100;
      }
    }
  } else {
    // Revenue itself is null — can't compute change
    insufficientDataFields.push('revenueChangePercent');
  }

  // ── 4. Upsert into daily_metrics ───────────────────────────────────────────
  await query(
    `INSERT INTO daily_metrics
       (business_profile_id, metric_date, revenue, revenue_change_percent,
        order_count, best_selling_product, ad_spend, repeat_customer_percent,
        insufficient_data_fields, computed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())
     ON CONFLICT (business_profile_id, metric_date)
     DO UPDATE SET
       revenue = EXCLUDED.revenue,
       revenue_change_percent = EXCLUDED.revenue_change_percent,
       order_count = EXCLUDED.order_count,
       best_selling_product = EXCLUDED.best_selling_product,
       ad_spend = EXCLUDED.ad_spend,
       repeat_customer_percent = EXCLUDED.repeat_customer_percent,
       insufficient_data_fields = EXCLUDED.insufficient_data_fields,
       computed_at = NOW()`,
    [
      businessProfileId,
      dateStr,
      revenue,
      revenueChangePercent,
      orderCount,
      bestSellingProduct,
      adSpend,
      repeatCustomerPercent,
      insufficientDataFields,
    ],
  );

  return {
    businessProfileId,
    date,
    revenue,
    revenueChangePercent,
    orderCount,
    bestSellingProduct,
    adSpend,
    repeatCustomerPercent,
    insufficientDataFields,
  };
}

/**
 * Compute the repeat customer percentage for a given date.
 * Repeat customers are those who placed more than 1 order in the last 7 days.
 *
 * @param businessProfileId - UUID of the Business_Profile
 * @param date              - The reference date
 * @param todayOrders       - Orders from the target date (already fetched)
 * @returns Repeat customer percentage (0–100), or 0 if no orders
 */
async function computeRepeatCustomerPercent(
  businessProfileId: string,
  date: Date,
  todayOrders: ShopifyOrder[],
): Promise<number> {
  if (todayOrders.length === 0) return 0;

  // Fetch last 7 days of Shopify data to count orders per customer
  const dateStr = date.toISOString().slice(0, 10);
  const sevenDaysAgo = new Date(`${dateStr}T00:00:00.000Z`);
  sevenDaysAgo.setUTCDate(sevenDaysAgo.getUTCDate() - 6); // inclusive of today = 7 days

  const dayEnd = new Date(`${dateStr}T23:59:59.999Z`);

  const historicalResult = await query<RawDataPullRow>(
    `SELECT data
     FROM raw_data_pulls
     WHERE business_profile_id = $1
       AND source = 'shopify'
       AND pulled_at >= $2
       AND pulled_at <= $3
     ORDER BY pulled_at DESC`,
    [businessProfileId, sevenDaysAgo, dayEnd],
  );

  // Collect all orders from the 7-day window
  const allOrders: ShopifyOrder[] = [];
  for (const row of historicalResult.rows) {
    const data = row.data as ShopifyRawData;
    allOrders.push(...(data.orders ?? []));
  }

  // Count orders per customer (by customer ID or email)
  const customerOrderCount: Record<string, number> = {};
  for (const order of allOrders) {
    const customerId = order.customer?.id
      ? String(order.customer.id)
      : order.email ?? 'unknown';
    customerOrderCount[customerId] = (customerOrderCount[customerId] ?? 0) + 1;
  }

  // Count today's orders from repeat customers (>1 order in 7-day window)
  let repeatOrders = 0;
  for (const order of todayOrders) {
    const customerId = order.customer?.id
      ? String(order.customer.id)
      : order.email ?? 'unknown';
    if ((customerOrderCount[customerId] ?? 0) > 1) {
      repeatOrders++;
    }
  }

  return (repeatOrders / todayOrders.length) * 100;
}

// ─── forecastInventoryDepletion ───────────────────────────────────────────────

/**
 * Forecast inventory depletion for all products of a Business_Profile.
 *
 * Computes daily sales velocity over the last 7 days and returns products
 * where stock will be depleted within 5 days (sorted ascending by daysRemaining).
 *
 * @param businessProfileId - UUID of the Business_Profile
 * @returns InventoryForecast[] for products with ≤5 days of stock remaining
 *
 * Requirements: 3.3, 6.3
 */
export async function forecastInventoryDepletion(
  businessProfileId: string,
): Promise<InventoryForecast[]> {
  // Fetch last 7 days of Shopify raw data
  const sevenDaysAgo = new Date();
  sevenDaysAgo.setUTCDate(sevenDaysAgo.getUTCDate() - 7);

  const shopifyResult = await query<RawDataPullRow>(
    `SELECT data
     FROM raw_data_pulls
     WHERE business_profile_id = $1
       AND source = 'shopify'
       AND pulled_at >= $2
     ORDER BY pulled_at DESC`,
    [businessProfileId, sevenDaysAgo],
  );

  if (!shopifyResult.rows || shopifyResult.rows.length === 0) {
    return [];
  }

  // Collect all orders and the most recent product inventory snapshot
  const allOrders: ShopifyOrder[] = [];
  let latestProducts: ShopifyProduct[] = [];
  let latestPulledAt: Date | null = null;

  for (const row of shopifyResult.rows) {
    const data = row.data as ShopifyRawData;
    if (!data) continue;
    allOrders.push(...(data.orders ?? []));

    // Use the most recent pull for current inventory levels
    if (latestPulledAt === null) {
      latestProducts = data.products ?? [];
      latestPulledAt = row.pulled_at;
    }
  }

  // Compute total units sold per product over the 7-day window
  const unitsSoldByProduct: Record<string, { title: string; unitsSold: number }> = {};

  for (const order of allOrders) {
    for (const item of order.line_items ?? []) {
      const productId = String(item.product_id);
      if (!unitsSoldByProduct[productId]) {
        unitsSoldByProduct[productId] = { title: item.title ?? productId, unitsSold: 0 };
      }
      unitsSoldByProduct[productId].unitsSold += item.quantity ?? 0;
    }
  }

  // Build inventory forecasts for each product
  const forecasts: InventoryForecast[] = [];

  for (const product of latestProducts) {
    const productId = String(product.id);

    // Sum inventory across all variants
    const currentStock = (product.variants ?? []).reduce(
      (sum, variant) => sum + (variant.inventory_quantity ?? 0),
      0,
    );

    const soldData = unitsSoldByProduct[productId];
    const totalUnitsSold = soldData?.unitsSold ?? 0;
    const dailyVelocity = totalUnitsSold / 7;

    let daysRemaining: number;
    if (dailyVelocity === 0) {
      // No sales velocity — stock won't deplete
      daysRemaining = Infinity;
    } else {
      daysRemaining = currentStock / dailyVelocity;
    }

    // Only include products with ≤5 days remaining
    if (daysRemaining <= 5) {
      forecasts.push({
        productName: product.title,
        daysRemaining,
        currentStock,
        dailyVelocity,
      });
    }
  }

  // Sort ascending by daysRemaining (most urgent first)
  forecasts.sort((a, b) => a.daysRemaining - b.daysRemaining);

  return forecasts;
}

// ─── computeAlertConditions ───────────────────────────────────────────────────

/**
 * Evaluate all alert conditions for a Business_Profile and return triggered alerts.
 *
 * Checks:
 *  - Revenue decline ≥20% vs prior day
 *  - ROAS decline ≥25% vs 7-day average
 *  - Low stock ≤3 days remaining
 *  - Retention decline ≥15 percentage points vs prior 7-day period
 *
 * @param businessProfileId - UUID of the Business_Profile
 * @returns AlertCondition[] for all triggered conditions
 *
 * Requirements: 6.1–6.4
 */
export async function computeAlertConditions(
  businessProfileId: string,
): Promise<AlertCondition[]> {
  const alerts: AlertCondition[] = [];

  // Get today's and yesterday's metrics from daily_metrics
  const today = new Date();
  const todayStr = today.toISOString().slice(0, 10);
  const yesterday = new Date(today);
  yesterday.setUTCDate(yesterday.getUTCDate() - 1);
  const yesterdayStr = yesterday.toISOString().slice(0, 10);

  // Fetch last 7 days of daily_metrics for ROAS and retention calculations
  const sevenDaysAgo = new Date(today);
  sevenDaysAgo.setUTCDate(sevenDaysAgo.getUTCDate() - 7);
  const sevenDaysAgoStr = sevenDaysAgo.toISOString().slice(0, 10);

  const metricsResult = await query<DailyMetricsRow & { metric_date: string }>(
    `SELECT metric_date, revenue, ad_spend, repeat_customer_percent
     FROM daily_metrics
     WHERE business_profile_id = $1
       AND metric_date >= $2
       AND metric_date <= $3
     ORDER BY metric_date DESC`,
    [businessProfileId, sevenDaysAgoStr, todayStr],
  );

  const metricsByDate: Record<string, DailyMetricsRow> = {};
  for (const row of metricsResult.rows) {
    metricsByDate[row.metric_date] = row;
  }

  const todayMetrics = metricsByDate[todayStr];
  const yesterdayMetrics = metricsByDate[yesterdayStr];

  // ── 1. Revenue decline alert (≥20% decline vs prior day) ──────────────────
  if (
    todayMetrics?.revenue !== null &&
    todayMetrics?.revenue !== undefined &&
    yesterdayMetrics?.revenue !== null &&
    yesterdayMetrics?.revenue !== undefined
  ) {
    const todayRevenue = parseFloat(todayMetrics.revenue!);
    const priorRevenue = parseFloat(yesterdayMetrics.revenue!);

    if (priorRevenue > 0 && todayRevenue <= 0.80 * priorRevenue) {
      alerts.push({
        type: 'revenue_decline',
        entityId: businessProfileId,
        currentValue: todayRevenue,
        referenceValue: priorRevenue,
        suggestedAction:
          'Revenue has dropped significantly. Consider running a flash sale or checking for any fulfilment issues.',
      });
    }
  }

  // ── 2. ROAS decline alert (≥25% decline vs 7-day average) ─────────────────
  // ROAS = revenue / ad_spend; compute per day and compare today vs 7-day avg
  if (
    todayMetrics?.revenue !== null &&
    todayMetrics?.revenue !== undefined &&
    todayMetrics?.ad_spend !== null &&
    todayMetrics?.ad_spend !== undefined
  ) {
    const todayRevenue = parseFloat(todayMetrics.revenue!);
    const todayAdSpend = parseFloat(todayMetrics.ad_spend!);

    if (todayAdSpend > 0) {
      const todayRoas = todayRevenue / todayAdSpend;

      // Compute 7-day average ROAS (excluding today)
      const priorDays = Object.entries(metricsByDate).filter(
        ([date]) => date !== todayStr,
      );

      const validRoasDays = priorDays.filter(([, m]) => {
        const rev = m.revenue !== null ? parseFloat(m.revenue!) : null;
        const spend = m.ad_spend !== null ? parseFloat(m.ad_spend!) : null;
        return rev !== null && spend !== null && spend > 0;
      });

      if (validRoasDays.length > 0) {
        let roasSum = 0;
        for (const [, m] of validRoasDays) {
          const rev = parseFloat(m.revenue!);
          const spend = parseFloat(m.ad_spend!);
          roasSum += rev / spend;
        }
        const sevenDayAvgRoas = roasSum / validRoasDays.length;

        if (todayRoas <= 0.75 * sevenDayAvgRoas) {
          alerts.push({
            type: 'roas_decline',
            entityId: businessProfileId,
            currentValue: todayRoas,
            referenceValue: sevenDayAvgRoas,
            suggestedAction:
              'Your ad return has dropped. Review your active campaigns and consider pausing underperforming ads.',
          });
        }
      }
    }
  }

  // ── 3. Low stock alert (≤3 days remaining) ─────────────────────────────────
  const inventoryForecasts = await forecastInventoryDepletion(businessProfileId);
  for (const forecast of inventoryForecasts) {
    if (forecast.daysRemaining <= 3) {
      alerts.push({
        type: 'low_stock',
        entityId: forecast.productName,
        currentValue: forecast.daysRemaining,
        referenceValue: 3,
        suggestedAction: `Restock "${forecast.productName}" immediately — only ${Math.ceil(forecast.daysRemaining)} day(s) of inventory remaining at current sales velocity.`,
      });
    }
  }

  // ── 4. Retention decline alert (≥15 pp decline vs prior 7-day period) ──────
  // Current 7-day period: last 7 days including today
  // Prior 7-day period: the 7 days before that
  const priorPeriodStart = new Date(today);
  priorPeriodStart.setUTCDate(priorPeriodStart.getUTCDate() - 14);
  const priorPeriodStartStr = priorPeriodStart.toISOString().slice(0, 10);

  const priorPeriodEnd = new Date(today);
  priorPeriodEnd.setUTCDate(priorPeriodEnd.getUTCDate() - 8);
  const priorPeriodEndStr = priorPeriodEnd.toISOString().slice(0, 10);

  const retentionResult = await query<{ metric_date: string; repeat_customer_percent: string | null }>(
    `SELECT metric_date, repeat_customer_percent
     FROM daily_metrics
     WHERE business_profile_id = $1
       AND metric_date >= $2
       AND metric_date <= $3`,
    [businessProfileId, priorPeriodStartStr, todayStr],
  );

  const retentionByDate: Record<string, number | null> = {};
  for (const row of retentionResult.rows) {
    retentionByDate[row.metric_date] =
      row.repeat_customer_percent !== null
        ? parseFloat(row.repeat_customer_percent)
        : null;
  }

  // Current 7-day average repeat %
  const currentPeriodDates = getDatesInRange(sevenDaysAgoStr, todayStr);
  const currentRetentionValues = currentPeriodDates
    .map((d) => retentionByDate[d])
    .filter((v): v is number => v !== null && v !== undefined);

  // Prior 7-day average repeat %
  const priorPeriodDates = getDatesInRange(priorPeriodStartStr, priorPeriodEndStr);
  const priorRetentionValues = priorPeriodDates
    .map((d) => retentionByDate[d])
    .filter((v): v is number => v !== null && v !== undefined);

  if (currentRetentionValues.length > 0 && priorRetentionValues.length > 0) {
    const currentAvgRetention =
      currentRetentionValues.reduce((a, b) => a + b, 0) / currentRetentionValues.length;
    const priorAvgRetention =
      priorRetentionValues.reduce((a, b) => a + b, 0) / priorRetentionValues.length;

    const retentionDecline = priorAvgRetention - currentAvgRetention;

    if (retentionDecline >= 15) {
      alerts.push({
        type: 'retention_decline',
        entityId: businessProfileId,
        currentValue: currentAvgRetention,
        referenceValue: priorAvgRetention,
        suggestedAction:
          'Repeat customer rate has dropped. Consider a re-engagement campaign or loyalty offer for past customers.',
      });
    }
  }

  return alerts;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Generate an array of date strings ('YYYY-MM-DD') between startStr and endStr (inclusive).
 */
function getDatesInRange(startStr: string, endStr: string): string[] {
  const dates: string[] = [];
  const current = new Date(`${startStr}T00:00:00.000Z`);
  const end = new Date(`${endStr}T00:00:00.000Z`);

  while (current <= end) {
    dates.push(current.toISOString().slice(0, 10));
    current.setUTCDate(current.getUTCDate() + 1);
  }

  return dates;
}
