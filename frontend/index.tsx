import './style.css';
import React, { useMemo, useState } from 'react';
import { initializeBlock, useBase, useRecords, useCustomProperties } from '@airtable/blocks/interface/ui';
import { FieldType, FieldConfig, Field } from '@airtable/blocks/interface/models';
import {
  ComposedChart,
  Line,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  ReferenceLine,
  Brush,
} from 'recharts';

function getCustomProperties(base: ReturnType<typeof useBase>) {
  const table = base.tables[0];
  if (!table) return [];

  const isDateField = (field: { id: Field['id']; config: FieldConfig }) =>
    field.config.type === FieldType.DATE ||
    field.config.type === FieldType.DATE_TIME ||
    field.config.type === FieldType.CREATED_TIME ||
    field.config.type === FieldType.FORMULA ||
    field.config.type === FieldType.LAST_MODIFIED_TIME;

  const dateFields = table.fields.filter(isDateField);
  const defaultStartField = dateFields.find((f) => f.name.toLowerCase().includes('created'));
  const defaultEndField = dateFields.find((f) => f.name.toLowerCase().includes('completed'));

  return [
    {
      key: 'startDateField',
      label: 'Start date',
      type: 'field' as const,
      table,
      shouldFieldBeAllowed: isDateField,
      defaultValue: defaultStartField,
    },
    {
      key: 'endDateField',
      label: 'End date',
      type: 'field' as const,
      table,
      shouldFieldBeAllowed: isDateField,
      defaultValue: defaultEndField,
    },
    {
      key: 'completedDateField',
      label: 'Completed date (for count bars)',
      type: 'field' as const,
      table,
      shouldFieldBeAllowed: isDateField,
      defaultValue: defaultEndField,
    },
    {
      key: 'title',
      label: 'Chart Title',
      type: 'string' as const,
      defaultValue: 'Projects In Progress Over Time',
    },
    {
      key: 'yAxisLabel',
      label: 'Y axis label',
      type: 'string' as const,
      defaultValue: 'Projects In Progress',
    },
    {
      key: 'dailyCountLabel',
      label: 'Daily count label',
      type: 'string' as const,
      defaultValue: 'Daily Count',
    },
    {
      key: 'rollingAverageLabel',
      label: 'Rolling average label',
      type: 'string' as const,
      defaultValue: 'Rolling Average',
    },
    {
      key: 'completedCountLabel',
      label: 'Completed count label',
      type: 'string' as const,
      defaultValue: 'Completed Count',
    },
  ];
}

interface DataPoint {
  date: string;
  timestamp: number;
  count: number;
  rollingAvg?: number;
  completedCount?: number;
  // Number of days in the completion bucket anchored on this day. Used to draw the bar
  // at 50% of its time period's width on the categorical (daily) X axis.
  completedSpanDays?: number;
  // Set on every day that falls under a completion bar's drawn width (not just the anchor
  // day) so the tooltip can report the bar's value anywhere along its hover width.
  coveredCompletedCount?: number;
}

type CompletedInterval = 'day' | 'week' | 'month' | 'year';

const COMPLETED_INTERVAL_OPTIONS: { value: CompletedInterval; label: string }[] = [
  { value: 'day', label: 'Days' },
  { value: 'week', label: 'Weeks' },
  { value: 'month', label: 'Months' },
  { value: 'year', label: 'Years' },
];

// Returns a stable key identifying the bucket a date falls into for the given interval.
// The key is the ISO date (YYYY-MM-DD) of the bucket's anchor day so it can double as a
// lookup against the daily data points on the chart's categorical X axis.
function getBucketKey(date: Date, interval: CompletedInterval): string {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  switch (interval) {
    case 'week': {
      // Anchor to the Monday of the week.
      const dayOfWeek = d.getDay(); // 0 = Sun .. 6 = Sat
      const daysSinceMonday = (dayOfWeek + 6) % 7;
      d.setDate(d.getDate() - daysSinceMonday);
      break;
    }
    case 'month':
      d.setDate(1);
      break;
    case 'year':
      d.setMonth(0, 1);
      break;
    case 'day':
    default:
      break;
  }
  return d.toISOString().split('T')[0] ?? '';
}

// Rounds a value up to a "nice" axis maximum (1, 2, 2.5, 5, 10 × a power of ten) with a
// little headroom, so the Y axis sits just above the highest plotted value.
function niceCeil(value: number): number {
  if (value <= 0) return 1;
  const withHeadroom = value * 1.05;
  const magnitude = Math.pow(10, Math.floor(Math.log10(withHeadroom)));
  const normalized = withHeadroom / magnitude;
  let niceNormalized;
  if (normalized <= 1) niceNormalized = 1;
  else if (normalized <= 2) niceNormalized = 2;
  else if (normalized <= 2.5) niceNormalized = 2.5;
  else if (normalized <= 5) niceNormalized = 5;
  else niceNormalized = 10;
  return niceNormalized * magnitude;
}

// Number of calendar days spanned by the bucket that `date` falls into. Months and years
// vary in length, so the span is computed from the actual period rather than assumed.
function getIntervalSpanDays(date: Date, interval: CompletedInterval): number {
  switch (interval) {
    case 'week':
      return 7;
    case 'month':
      return new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
    case 'year': {
      const year = date.getFullYear();
      const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
      return isLeap ? 366 : 365;
    }
    case 'day':
    default:
      return 1;
  }
}

// Custom bar renderer that sizes each completion bar to 50% of its time period's width.
// The X axis is categorical with one band per day, so with barCategoryGap={0} the `width`
// recharts hands us equals the pixel width of a single day; multiplying by the bucket's
// span (in days) recovers the period width, and half of that is drawn centered in the period.
interface CompletedBarShapeProps {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  fill?: string;
  payload?: DataPoint;
}

function CompletedBarShape(props: CompletedBarShapeProps): React.ReactElement | null {
  const { x = 0, y = 0, width = 0, height = 0, fill, payload } = props;
  if (!payload || payload.completedCount == null) return null;

  const pixelsPerDay = width; // one categorical band == one day (barCategoryGap is 0)
  const spanDays = payload.completedSpanDays ?? 1;
  const periodWidth = spanDays * pixelsPerDay;
  const barWidth = Math.max(1, periodWidth * 0.5);
  // Center the bar on the anchor day, which is the period's mark on the X axis (e.g. the
  // Jan 1 "2026" tick), so the bar sits centered under that label.
  const anchorCenter = x + pixelsPerDay / 2;
  const left = anchorCenter - barWidth / 2;

  return <rect x={left} y={y} width={barWidth} height={height} fill={fill} fillOpacity={0.75} />;
}

function ProjectsInProgressChart(): React.ReactElement {
  const base = useBase();
  const table = base.tables[0];
  const { customPropertyValueByKey, errorState } = useCustomProperties(getCustomProperties);
  const [isDailyCountVisible, setIsDailyCountVisible] = useState(true);
  const [isRollingAvgVisible, setIsRollingAvgVisible] = useState(false);
  const [rollingAverageDays, setRollingAverageDays] = useState(30);
  const [isCompletedCountVisible, setIsCompletedCountVisible] = useState(false);
  const [completedInterval, setCompletedInterval] = useState<CompletedInterval>('week');
  const [isDarkMode, setIsDarkMode] = useState(false);
  // The Brush's live range is tracked in a ref (updated on every drag tick) rather
  // than React state, so dragging does NOT re-render the chart. Re-rendering on each
  // drag tick rebuilds every child with new inline props, which makes recharts bump
  // its updateId and reset the Brush traveller mid-drag (the "1px per drag" bug).
  // Preset buttons apply a range by bumping `brushKey`, which remounts the Brush.
  const liveBrushRange = React.useRef<{ startIndex?: number; endIndex?: number }>({});
  const [brushKey, setBrushKey] = useState(0);

  const theme = isDarkMode ? {
    bg: 'bg-gray-900',
    textMain: 'text-gray-200',
    textMuted: 'text-gray-400',
    axisStroke: '#9ca3af',
    axisLine: '#4b5563',
    gridStroke: '#374151',
    tooltipBg: '#1f2937',
    tooltipBorder: '#374151',
    brushFill: '#374151',
    brushStroke: '#9ca3af',
    yearLine: '#6b7280',
    monthLine: '#374151',
  } : {
    bg: 'bg-white',
    textMain: 'text-gray-800',
    textMuted: 'text-gray-600',
    axisStroke: '#6b7280',
    axisLine: '#d1d5db',
    gridStroke: '#e5e7eb',
    tooltipBg: 'white',
    tooltipBorder: '#e5e7eb',
    brushFill: '#e5e7eb',
    brushStroke: '#3b3b3bff',
    yearLine: '#e5e7eb',
    monthLine: '#e5e7eb',
  };

  const startDateField = customPropertyValueByKey?.startDateField as Field | undefined;
  const endDateField = customPropertyValueByKey?.endDateField as Field | undefined;
  const completedDateField = customPropertyValueByKey?.completedDateField as Field | undefined;
  const chartTitle = (customPropertyValueByKey?.title as string) || 'Projects In Progress Over Time';
  const yAxisLabel = (customPropertyValueByKey?.yAxisLabel as string) || 'Projects In Progress';
  const dailyCountLabel = (customPropertyValueByKey?.dailyCountLabel as string) || 'Daily Count';
  const rollingAverageLabel = (customPropertyValueByKey?.rollingAverageLabel as string) || 'Rolling Average';
  const completedCountLabel = (customPropertyValueByKey?.completedCountLabel as string) || 'Completed Count';
  const showRollingAverage = true;

  const prevDataLength = React.useRef(0);

  const records = useRecords(table);

  const chartData = useMemo(() => {
    if (!startDateField || !endDateField || !records || records.length === 0) {
      return [];
    }

    const projectRanges: { start: Date; end: Date }[] = [];
    const completedDates: Date[] = [];
    let minDate: Date | null = null;
    let maxDate: Date | null = null;

    const parseDateCell = (value: unknown): Date | null => {
      if (!value) return null;
      const dateStr = typeof value === 'string' ? value : (value as { date?: string }).date || String(value);
      const parsed = new Date(dateStr);
      return isNaN(parsed.getTime()) ? null : parsed;
    };

    for (const record of records) {
      const startDate = parseDateCell(record.getCellValue(startDateField));
      const endDate = parseDateCell(record.getCellValue(endDateField));

      if (!startDate || !endDate) continue;
      if (endDate < startDate) continue;

      projectRanges.push({ start: startDate, end: endDate });

      if (!minDate || startDate < minDate) minDate = startDate;
      if (!maxDate || endDate > maxDate) maxDate = endDate;
    }

    // Collect the completed dates for the count bars. These are counted independently of
    // the in-progress ranges, and the chart's date domain is expanded to include them so
    // every completion is visible on the same X axis.
    if (completedDateField) {
      for (const record of records) {
        const completedDate = parseDateCell(record.getCellValue(completedDateField));
        if (!completedDate) continue;
        completedDates.push(completedDate);

        if (!minDate || completedDate < minDate) minDate = completedDate;
        if (!maxDate || completedDate > maxDate) maxDate = completedDate;
      }
    }

    if (!minDate || !maxDate || projectRanges.length === 0) {
      return [];
    }

    // Tally completions into interval buckets keyed by the bucket's anchor day.
    const completedCountByBucket = new Map<string, number>();
    for (const completedDate of completedDates) {
      const key = getBucketKey(completedDate, completedInterval);
      completedCountByBucket.set(key, (completedCountByBucket.get(key) ?? 0) + 1);
    }
    // Track which buckets have already been placed so each bucket's total lands on the
    // first day of that bucket within the data range (one bar per bucket).
    const placedBuckets = new Set<string>();
    // Anchor day indices for each placed bucket, used to spread the bar's value across the
    // days its drawn width covers (for the tooltip).
    const barAnchors: { index: number; count: number; spanDays: number }[] = [];

    const data: DataPoint[] = [];
    const currentDate = new Date(minDate);
    currentDate.setHours(0, 0, 0, 0);
    maxDate.setHours(0, 0, 0, 0);

    while (currentDate <= maxDate) {
      let count = 0;
      for (const range of projectRanges) {
        const rangeStart = new Date(range.start);
        rangeStart.setHours(0, 0, 0, 0);
        const rangeEnd = new Date(range.end);
        rangeEnd.setHours(0, 0, 0, 0);

        if (currentDate >= rangeStart && currentDate <= rangeEnd) {
          count++;
        }
      }

      const dateStr = currentDate.toISOString().split('T')[0] ?? '';

      // Place each bucket's total completion count on the first day of the bucket that
      // appears in the data range; all other days stay undefined so bars don't stack and
      // only one bar is drawn per bucket.
      let completedCount: number | undefined;
      let completedSpanDays: number | undefined;
      const bucketKey = getBucketKey(currentDate, completedInterval);
      if (completedCountByBucket.has(bucketKey) && !placedBuckets.has(bucketKey)) {
        completedCount = completedCountByBucket.get(bucketKey);
        completedSpanDays = getIntervalSpanDays(currentDate, completedInterval);
        placedBuckets.add(bucketKey);
        barAnchors.push({ index: data.length, count: completedCount ?? 0, spanDays: completedSpanDays });
      }

      data.push({
        date: dateStr,
        timestamp: currentDate.getTime(),
        count,
        completedCount,
        completedSpanDays,
      });

      currentDate.setDate(currentDate.getDate() + 1);
    }

    // Spread each bar's value across the days its drawn width covers. The bar is 50% of the
    // period wide and centered on the anchor day, so it covers 0.25 * spanDays on each side.
    // This lets the tooltip report the bar's value anywhere along its hover width, matching
    // what's drawn on screen.
    for (const anchor of barAnchors) {
      const halfCoverDays = Math.round(0.25 * anchor.spanDays);
      const startIdx = Math.max(0, anchor.index - halfCoverDays);
      const endIdx = Math.min(data.length - 1, anchor.index + halfCoverDays);
      for (let i = startIdx; i <= endIdx; i++) {
        const point = data[i];
        if (point) {
          point.coveredCompletedCount = anchor.count;
        }
      }
    }

    if (showRollingAverage && rollingAverageDays > 1) {
      for (let i = 0; i < data.length; i++) {
        const startIdx = Math.max(0, i - rollingAverageDays + 1);
        let sum = 0;
        let validCount = 0;
        for (let j = startIdx; j <= i; j++) {
          const dataPoint = data[j];
          if (dataPoint) {
            sum += dataPoint.count;
            validCount++;
          }
        }
        const point = data[i];
        if (point) {
          point.rollingAvg = validCount > 0 ? sum / validCount : 0;
        }
      }
    }

    return data;
  }, [records, startDateField, endDateField, completedDateField, completedInterval, showRollingAverage, rollingAverageDays]);

  const timeBoundaries = useMemo(() => {
    if (chartData.length === 0) return [];

    const boundaries: { date: string; label: string; isYear: boolean; year: number }[] = [];
    let currentMonth = -1;
    let currentYear = -1;

    for (const point of chartData) {
      const dateParts = point.date.split('-');
      if (dateParts.length !== 3) continue;

      const year = parseInt(dateParts[0], 10);
      const month = parseInt(dateParts[1], 10) - 1;

      if (year !== currentYear || month !== currentMonth) {
        const isYear = year !== currentYear;
        currentYear = year;
        currentMonth = month;

        const dateObj = new Date(year, month, 1);
        const label = isYear ? String(year) : dateObj.toLocaleDateString('en-US', { month: 'short' });

        boundaries.push({ date: point.date, label, isYear, year });
      }
    }

    return boundaries;
  }, [chartData]);

  const yearBoundaries = useMemo(() => {
    return timeBoundaries.filter((b) => b.isYear);
  }, [timeBoundaries]);

  // Fit the Y axis to only the series that are currently toggled on. The daily-count line
  // stays mounted (hidden) for tooltip activation, so recharts' auto-domain would otherwise
  // keep sizing the axis to its values even when it's disabled.
  const yAxisMax = useMemo(() => {
    let max = 0;
    for (const point of chartData) {
      if (isDailyCountVisible) max = Math.max(max, point.count);
      if (showRollingAverage && isRollingAvgVisible && point.rollingAvg != null) {
        max = Math.max(max, point.rollingAvg);
      }
      if (isCompletedCountVisible && point.completedCount != null) {
        max = Math.max(max, point.completedCount);
      }
    }
    return niceCeil(max);
  }, [chartData, isDailyCountVisible, isRollingAvgVisible, isCompletedCountVisible, showRollingAverage]);

  if (errorState) {
    return (
      <div className={`flex items-center justify-center h-full ${theme.bg} p-4`}>
        <p className="text-red-500">Error loading custom properties</p>
      </div>
    );
  }

  if (!startDateField || !endDateField) {
    return (
      <div className={`flex items-center justify-center h-full ${theme.bg} p-8`}>
        <div className="text-center max-w-md">
          <p className={`${theme.textMuted} text-lg mb-4`}>
            Please configure the Start Date and End Date fields in the properties panel.
          </p>
          <p className={`${theme.textMuted} text-sm opacity-80`}>
            Select date fields that represent when projects start and when they are completed.
          </p>
        </div>
      </div>
    );
  }

  if (chartData.length === 0) {
    return (
      <div className={`flex items-center justify-center h-full ${theme.bg} p-8`}>
        <div className="text-center">
          <p className={`${theme.textMuted} text-lg`}>
            No valid project data found.
          </p>
          <p className={`${theme.textMuted} text-sm opacity-80 mt-2`}>
            Ensure records have both start and end dates, with end dates after start dates.
          </p>
        </div>
      </div>
    );
  }

  const formatBrushTick = (value: string) => {
    const boundary = timeBoundaries.find((b) => b.date === value);
    if (boundary) {
      return boundary.label;
    }
    return '';
  };

  const xTicks = timeBoundaries.map((b) => b.date);

  const applyBrushRange = (startIndex: number, endIndex: number) => {
    // Set the live range and remount the Brush (via key) so it adopts the preset.
    // Deliberately avoids state that re-renders on every drag tick — see liveBrushRange.
    liveBrushRange.current = { startIndex, endIndex };
    setBrushKey((k) => k + 1);
  };

  const handleRangeClick = (rangeType: string) => {
    if (chartData.length === 0) return;
    const lastIndex = chartData.length - 1;
    const lastDate = new Date(chartData[lastIndex].timestamp);
    let targetDate = new Date(lastDate);

    switch (rangeType) {
      case '1W':
        targetDate.setDate(targetDate.getDate() - 7);
        break;
      case '1M':
        targetDate.setMonth(targetDate.getMonth() - 1);
        break;
      case '6M':
        targetDate.setMonth(targetDate.getMonth() - 6);
        break;
      case 'YTD':
        targetDate = new Date(lastDate.getFullYear(), 0, 1);
        break;
      case '1Y':
        targetDate.setFullYear(targetDate.getFullYear() - 1);
        break;
      case 'All':
        applyBrushRange(0, lastIndex);
        return;
    }

    const targetTime = targetDate.getTime();
    let startIndex = chartData.findIndex(d => d.timestamp >= targetTime);
    if (startIndex === -1) startIndex = 0;

    applyBrushRange(startIndex, lastIndex);
  };

  React.useEffect(() => {
    if (chartData.length === 0) return;
    
    // Default to '1Y' when data first loads
    if (prevDataLength.current === 0) {
      handleRangeClick('1Y');
    }
    prevDataLength.current = chartData.length;
  }, [chartData.length]);

  const intervalCompletedLabel = {
    day: 'Daily',
    week: 'Weekly',
    month: 'Monthly',
    year: 'Yearly',
  }[completedInterval];

  // Custom tooltip so the completion bar's value shows anywhere along its hover width
  // (via coveredCompletedCount), not only on the bucket's anchor day.
  const renderTooltipContent = ({ active, payload }: { active?: boolean; payload?: { payload?: DataPoint }[] }) => {
    if (!active || !payload || payload.length === 0) return null;
    const point = payload[0]?.payload;
    if (!point) return null;

    const dateLabel = new Date(point.date).toLocaleDateString('en-US', {
      weekday: 'short',
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });

    return (
      <div
        style={{
          backgroundColor: theme.tooltipBg,
          border: `1px solid ${theme.tooltipBorder}`,
          borderRadius: '6px',
          fontSize: '12px',
          color: theme.axisStroke,
          padding: '8px 10px',
          lineHeight: 1.5,
        }}
      >
        <div style={{ marginBottom: 4, color: theme.axisStroke }}>{dateLabel}</div>
        {isDailyCountVisible && <div style={{ color: '#166ee1' }}>Projects: {point.count}</div>}
        {showRollingAverage && isRollingAvgVisible && point.rollingAvg != null && (
          <div style={{ color: '#dc043b' }}>
            {rollingAverageDays}-Day Avg: {point.rollingAvg.toFixed(1)}
          </div>
        )}
        {isCompletedCountVisible && point.coveredCompletedCount != null && (
          <div style={{ color: '#16a34a' }}>
            {intervalCompletedLabel} Completed: {point.coveredCompletedCount}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className={`w-full h-full ${theme.bg} p-4 flex flex-col transition-colors duration-300`}>
      <div className="mb-4">
        <h2 className={`text-lg font-semibold ${theme.textMain} mb-2`}>
          {chartTitle}
        </h2>
        <div className="flex gap-2">
          {['1W', '1M', '6M', 'YTD', '1Y', 'All'].map((range) => (
            <button
              key={range}
              onClick={() => handleRangeClick(range)}
              className={`px-3 py-1 text-xs font-medium rounded border transition-colors ${
                isDarkMode 
                  ? 'bg-gray-800 border-gray-600 text-gray-200 hover:bg-gray-700' 
                  : 'bg-white border-gray-300 text-gray-700 hover:bg-gray-50'
              }`}
            >
              {range}
            </button>
          ))}
        </div>
      </div>
      <div className="flex-1 min-h-0">
        <ResponsiveContainer width="100%" height="100%">
          <ComposedChart
            data={chartData}
            margin={{ top: 20, right: 30, left: 20, bottom: 35 }}
            barCategoryGap={0}
          >
            <CartesianGrid vertical={false} strokeDasharray="3 3" stroke={theme.gridStroke} />
            <XAxis
              dataKey="date"
              height={50}
              tickLine={{ stroke: theme.axisStroke }}
              axisLine={{ stroke: theme.axisLine }}
              ticks={xTicks}
              interval={0}
              tick={(props: any) => {
                const { x, y, payload } = props;
                const boundary = timeBoundaries.find((b) => b.date === payload.value);
                if (!boundary) return null;

                const dateParts = boundary.date.split('-');
                const monthIndex = parseInt(dateParts[1], 10) - 1;
                const monthName = new Date(2000, monthIndex, 1).toLocaleDateString('en-US', { month: 'short' });

                return (
                  <g transform={`translate(${x},${y})`}>
                    <text
                      x={0}
                      y={0}
                      dy={16}
                      textAnchor="middle"
                      fill={theme.axisStroke}
                      fontSize={10}
                      fontWeight={400}
                    >
                      {boundary.isYear ? monthName : boundary.label}
                    </text>
                    {boundary.isYear && (
                      <text
                        x={0}
                        y={0}
                        dy={28}
                        textAnchor="middle"
                        fill={theme.axisStroke}
                        fontSize={12}
                        fontWeight={600}
                      >
                        {boundary.label}
                      </text>
                    )}
                  </g>
                );
              }}
            />
            <YAxis
              domain={[0, yAxisMax]}
              // Honor the computed domain exactly. Without this, recharts expands the domain
              // to fit the always-mounted (but hidden) daily-count line, pushing the axis max
              // far above the visible series and shrinking the completed bars.
              allowDataOverflow={true}
              allowDecimals={false}
              tick={{ fontSize: 12, fill: theme.axisStroke }}
              tickLine={{ stroke: theme.axisStroke }}
              axisLine={{ stroke: theme.axisLine }}
              label={{
                value: yAxisLabel,
                angle: -90,
                position: 'insideLeft',
                style: { textAnchor: 'middle', fill: theme.axisStroke, fontSize: 12 },
              }}
            />
            <Tooltip content={renderTooltipContent} />
            {timeBoundaries.filter(b => !b.isYear).map((boundary) => (
              <ReferenceLine
                key={boundary.date}
                x={boundary.date}
                stroke={theme.monthLine}
                strokeDasharray="3 3"
                strokeOpacity={isDarkMode ? 0.4 : 0.2}
              />
            ))}
            {yearBoundaries.map((boundary) => (
              <ReferenceLine
                key={boundary.year}
                x={boundary.date}
                stroke={theme.yearLine}
                strokeWidth={isDarkMode ? 1 : 2}
                strokeDasharray="none"
              />
            ))}
            {isCompletedCountVisible && (
              <Bar
                dataKey="completedCount"
                fill="#16a34a"
                name="completedCount"
                shape={<CompletedBarShape />}
                isAnimationActive={false}
              />
            )}
            {/* Always mounted so the shared tooltip activates on every day (this series has
                a value for each day). When the daily count is toggled off we hide it
                visually via strokeOpacity rather than unmounting it, otherwise the tooltip
                would only fire on the completion bars' anchor days. */}
            <Line
              type="monotone"
              dataKey="count"
              stroke="#166ee1"
              strokeOpacity={isDailyCountVisible ? 1 : 0}
              strokeWidth={1.5}
              dot={false}
              activeDot={isDailyCountVisible}
              name="count"
            />
            {showRollingAverage && isRollingAvgVisible && (
              <Line
                type="monotone"
                dataKey="rollingAvg"
                stroke="#dc043b"
                strokeWidth={2}
                dot={false}
                name="rollingAvg"
              />
            )}
            <Brush
              key={brushKey}
              dataKey="date"
              height={30}
              fill={theme.brushFill}
              stroke={theme.brushStroke}
              tickFormatter={formatBrushTick}
              startIndex={liveBrushRange.current.startIndex}
              endIndex={liveBrushRange.current.endIndex}
              onChange={(newRange: any) => {
                // Track the drag position without triggering a re-render. Keeping this
                // in sync with the chart's internal range prevents a snap-back when an
                // unrelated re-render (e.g. dark-mode toggle) rebuilds the children.
                liveBrushRange.current = { startIndex: newRange.startIndex, endIndex: newRange.endIndex };
              }}
            />
          </ComposedChart>
        </ResponsiveContainer>
      </div>
      <div className={`mt-4 flex flex-wrap items-start gap-6 text-sm ${theme.textMuted}`}>
        <div
          className={`flex items-center gap-2 cursor-pointer transition-opacity ${!isDailyCountVisible ? 'opacity-50' : ''}`}
          onClick={() => setIsDailyCountVisible(!isDailyCountVisible)}
        >
          <div className="w-4 h-0.5 bg-blue-500"></div>
          <span>{dailyCountLabel}</span>
        </div>
        {showRollingAverage && (
          <div className="flex flex-col gap-2">
            <div
              className={`flex items-center gap-2 cursor-pointer transition-opacity ${!isRollingAvgVisible ? 'opacity-50' : ''}`}
              onClick={() => setIsRollingAvgVisible(!isRollingAvgVisible)}
            >
              <div className="w-4 h-0.5 bg-red-500"></div>
              <span>{rollingAverageDays}-Day {rollingAverageLabel}</span>
            </div>
            {isRollingAvgVisible && (
              <div className="flex items-center gap-2 ml-6">
                <input
                  type="range"
                  min="10"
                  max="365"
                  value={rollingAverageDays}
                  onChange={(e) => setRollingAverageDays(parseInt(e.target.value, 10))}
                  className={`w-32 h-1 rounded-lg appearance-none cursor-pointer ${isDarkMode ? 'bg-gray-600' : 'bg-gray-200'}`}
                />
              </div>
            )}
          </div>
        )}
        <div className="flex items-center gap-3">
          <div
            className={`flex items-center gap-2 cursor-pointer transition-opacity ${!isCompletedCountVisible ? 'opacity-50' : ''}`}
            onClick={() => setIsCompletedCountVisible(!isCompletedCountVisible)}
          >
            <div className="w-3 h-3 bg-green-600 rounded-sm"></div>
            <span>{completedCountLabel}</span>
          </div>
          <select
            value={completedInterval}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => setCompletedInterval(e.target.value as CompletedInterval)}
            className={`px-2 py-1 text-xs font-medium rounded border transition-colors cursor-pointer ${
              isDarkMode
                ? 'bg-gray-800 border-gray-600 text-gray-200'
                : 'bg-white border-gray-300 text-gray-700'
            }`}
          >
            {COMPLETED_INTERVAL_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
        <div className="ml-auto">
          <button
            onClick={() => setIsDarkMode(!isDarkMode)}
            aria-label={isDarkMode ? 'Switch to light mode' : 'Switch to dark mode'}
            title={isDarkMode ? 'Switch to light mode' : 'Switch to dark mode'}
            className={`p-1.5 rounded transition-colors ${
              isDarkMode
                ? 'text-gray-200 hover:bg-gray-800'
                : 'text-gray-800 hover:bg-gray-100'
            }`}
          >
            {isDarkMode ? (
              // Sun
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="4" />
                <line x1="12" y1="2" x2="12" y2="4" />
                <line x1="12" y1="20" x2="12" y2="22" />
                <line x1="4.22" y1="4.22" x2="5.64" y2="5.64" />
                <line x1="18.36" y1="18.36" x2="19.78" y2="19.78" />
                <line x1="2" y1="12" x2="4" y2="12" />
                <line x1="20" y1="12" x2="22" y2="12" />
                <line x1="4.22" y1="19.78" x2="5.64" y2="18.36" />
                <line x1="18.36" y1="5.64" x2="19.78" y2="4.22" />
              </svg>
            ) : (
              // Moon
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
              </svg>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}

initializeBlock({ interface: () => <ProjectsInProgressChart /> });