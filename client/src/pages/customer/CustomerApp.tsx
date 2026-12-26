import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import QRCode from 'qrcode';
import {
  Search,
  Star,
  Clock,
  CheckCircle2,
  ChefHat,
  Utensils,
  Receipt,
  Sparkles,
  Plus,
  Minus,
  Trash2,
  AlertCircle,
  ShieldCheck,
  ArrowLeft,
  Gamepad2,
  Wifi,
  WifiOff,
  QrCode,
  SlidersHorizontal,
} from 'lucide-react';
import {
  apiFetch,
  createSocketConnection,
  formatMoney,
  formatTimeAgo,
  newIdempotencyKey,
  resolveAssetUrl,
} from '../../api/client';
import { QrCameraScanner } from '../../components/QrCameraScanner';

const CUSTOMER_TOKEN_KEY = 'res_customer_token_local';

interface MenuItem {
  id: number;
  category_id: number;
  category_name: string;
  name: string;
  description: string;
  price_cents: number;
  diet_type: 'VEG' | 'NON_VEG';
  image_url: string;
  prep_time_mins: number;
  is_combo: number;
  avg_rating: number;
  rating_count: number;
  is_available: number;
  unavailable_reason: string;
  customizationConfig?: {
    spiceLevels: string[];
    options: string[];
  };
}

interface Offer {
  id: number;
  title: string;
  description: string;
  offer_type: 'PERCENT_DISCOUNT' | 'FLAT_DISCOUNT' | 'COMBO';
  discount_percent: number;
  discount_cents: number;
  min_order_cents: number;
  food_item_id: number | null;
}

interface CartEntry {
  item: MenuItem;
  quantity: number;
  instruction: string;
  spiceLevel?: string;
  selectedOptions?: string[];
  customNote?: string;
}

function buildInstructionString(
  spiceLevel?: string,
  selectedOptions?: string[],
  customNote?: string
): string {
  const parts: string[] = [];
  if (spiceLevel) parts.push(`Spice: ${spiceLevel}`);
  if (selectedOptions && selectedOptions.length > 0) parts.push(selectedOptions.join(', '));
  if (customNote && customNote.trim()) parts.push(`Note: ${customNote.trim()}`);
  return parts.join(' | ');
}

interface OrderRecord {
  id: number;
  status: 'PLACED' | 'ACCEPTED' | 'PREPARING' | 'READY' | 'SERVED' | 'CANCELLED';
  priority: string;
  subtotal_cents: number;
  discount_cents: number;
  tax_cents: number;
  total_cents: number;
  created_at: string;
  orderNotes?: string[];
  items: Array<{
    id: number;
    food_item_id: number;
    item_name_snapshot: string;
    unit_price_cents: number;
    quantity: number;
    line_total_cents: number;
    instruction?: string;
  }>;
}

interface SessionData {
  session: {
    id: number;
    restaurant_id: number;
    table_id: number;
    table_number: string;
    guest_name: string;
    restaurant_name: string;
    currency: string;
    tax_rate: number;
    status: 'PENDING_VERIFICATION' | 'OTP_SENT' | 'VERIFIED' | 'REJECTED' | 'BILL_REQUESTED' | 'CLOSED';
  };
  otpState: {
    expires_at: string;
    attempts: number;
    max_attempts: number;
    verified_at: string | null;
  } | null;
  orders: OrderRecord[];
  bill: {
    id: number;
    subtotal_cents: number;
    discount_cents: number;
    tax_cents: number;
    tip_cents: number;
    total_cents: number;
    status: 'OPEN' | 'PENDING_PAYMENT' | 'PAID';
  } | null;
  payments: Array<{
    id: number;
    method: string;
    amount_cents: number;
    status: string;
    provider_ref: string | null;
    error_message: string | null;
  }>;
  integrations?: {
    phonePe: { configured: boolean; missing: string[] };
    upi: { configured: boolean; missing: string[] };
    aiRecommendations?: { configured: boolean; missing: string[] };
  };
}

interface QuizQuestion {
  id: number;
  question: string;
  options: string[];
  correctIndex: number;
  funFact: string;
}

function StepDots({ step }: { step: 1 | 2 | 3 }) {
  return (
    <div className="flex items-center gap-1.5">
      {[1, 2, 3].map((idx) => (
        <span
          key={idx}
          className={`h-1.5 rounded-full transition-all ${
            idx <= step ? 'w-5 bg-rose-600' : 'w-2 bg-stone-300'
          }`}
        />
      ))}
    </div>
  );
}

function extractQrPayloadFromSearch(params: URLSearchParams): string | null {
  const embeddedQr = params.get('qr');
  if (embeddedQr && embeddedQr.trim()) {
    return embeddedQr.trim();
  }
  const restaurantId = params.get('restaurantId');
  const tableId = params.get('tableId');
  const qrToken = params.get('qrToken');
  const signature = params.get('signature');
  if (restaurantId && tableId && qrToken && signature) {
    const forwardParams = new URLSearchParams({
      restaurantId,
      tableId,
      qrToken,
      signature,
    });
    return `${window.location.origin}/customer?${forwardParams.toString()}`;
  }
  return null;
}

export function CustomerApp() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [customerToken, setCustomerToken] = useState<string | null>(() =>
    localStorage.getItem(CUSTOMER_TOKEN_KEY)
  );

  const [sessionData, setSessionData] = useState<SessionData | null>(null);
  const [categories, setCategories] = useState<Array<{ id: number; name: string }>>([]);
  const [menuItems, setMenuItems] = useState<MenuItem[]>([]);
  const [offers, setOffers] = useState<Offer[]>([]);
  const [quizzes, setQuizzes] = useState<QuizQuestion[]>([]);

  const [socketConnected, setSocketConnected] = useState(false);
  const [loading, setLoading] = useState(false);
  const [bannerError, setBannerError] = useState('');
  const [bannerInfo, setBannerInfo] = useState('');

  // Step 2: Ready to order & OTP
  const [showReadyPopup, setShowReadyPopup] = useState(false);
  const [verificationRequested, setVerificationRequested] = useState(false);
  const [otpInput, setOtpInput] = useState('');

  // Step 3: Menu filters
  const [activeTab, setActiveTab] = useState<'menu' | 'orders' | 'bill' | 'feedback' | 'quiz'>('menu');
  const [dietFilter, setDietFilter] = useState<'ALL' | 'VEG' | 'NON_VEG'>('ALL');
  const [categoryFilter, setCategoryFilter] = useState<number | 'ALL'>('ALL');
  const [searchText, setSearchText] = useState('');
  const [sortBy, setSortBy] = useState<'rating' | 'price_asc' | 'price_desc'>('rating');
  const [filtersOpen, setFiltersOpen] = useState(false);

  // Step 4 & 5: Cart & Review & Order
  const [cart, setCart] = useState<CartEntry[]>([]);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [detailsExpanded, setDetailsExpanded] = useState(true);
  const [guestNameInput, setGuestNameInput] = useState('');
  const [orderNote, setOrderNote] = useState('');
  const [selectedOfferId, setSelectedOfferId] = useState<number | undefined>(undefined);
  const [pendingOrderKey, setPendingOrderKey] = useState<string>(() => newIdempotencyKey('ord'));

  // Food Customization Modal state
  const [customizingItem, setCustomizingItem] = useState<MenuItem | null>(null);
  const [customSpice, setCustomSpice] = useState<string>('');
  const [customOptions, setCustomOptions] = useState<string[]>([]);
  const [customNote, setCustomNote] = useState<string>('');
  const [lastSelectedFoodId, setLastSelectedFoodId] = useState<number | undefined>(undefined);

  // Smart Food Combination Popup state
  const [comboModal, setComboModal] = useState<{
    primaryItem: { id: number; name: string; price_cents: number };
    suggestedItems: MenuItem[];
    suggestedTotalCents: number;
    combinedTotalCents: number;
  } | null>(null);
  const [comboDismissed, setComboDismissed] = useState(false);
  const [comboPromptedIds, setComboPromptedIds] = useState<number[]>([]);

  // AI Food Recommendations state
  const [aiPreferenceNote, setAiPreferenceNote] = useState('');
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState('');
  const [aiRecs, setAiRecs] = useState<Array<{ item: MenuItem; reason: string }>>([]);

  // Step 7: Payment message
  const [paymentMessage, setPaymentMessage] = useState('');
  const [upiIntent, setUpiIntent] = useState<{ uri: string; qrDataUrl: string } | null>(null);

  // Step 8: Feedback
  const [overallRating, setOverallRating] = useState(5);
  const [itemRatings, setItemRatings] = useState<Record<number, number>>({});
  const [feedbackComment, setFeedbackComment] = useState('');
  const [feedbackSuggestion, setFeedbackSuggestion] = useState('');
  const [tipRupees, setTipRupees] = useState('0');
  const [feedbackSubmitted, setFeedbackSubmitted] = useState(false);

  // Step 9: Quiz state
  const [quizIndex, setQuizIndex] = useState(0);
  const [quizChoice, setQuizChoice] = useState<number | null>(null);
  const [quizScore, setQuizScore] = useState(0);

  const handledUrlQrRef = useRef<string | null>(null);
  const readyPopupHandledSessionIdRef = useRef<number | null>(null);
  const verificationInFlightRef = useRef(false);

  const loadSessionAndMenu = useCallback(async (tok: string | null) => {
    if (!tok) return;
    try {
      const sData = await apiFetch<SessionData>('/api/customer/session', { customerToken: tok });
      setSessionData(sData);
      setGuestNameInput((prev) => prev || sData.session.guest_name || 'Table Guest');

      if (
        sData.session.status === 'PENDING_VERIFICATION' &&
        readyPopupHandledSessionIdRef.current !== sData.session.id
      ) {
        setShowReadyPopup(true);
      } else if (sData.session.status !== 'PENDING_VERIFICATION') {
        setShowReadyPopup(false);
      }

      if (['VERIFIED', 'BILL_REQUESTED'].includes(sData.session.status)) {
        const mData = await apiFetch<{
          categories: Array<{ id: number; name: string }>;
          items: MenuItem[];
          offers: Offer[];
        }>('/api/customer/menu', { customerToken: tok });
        setCategories(mData.categories);
        setMenuItems(mData.items);
        setOffers(mData.offers);
      }

      const qData = await apiFetch<{ questions: QuizQuestion[] }>('/api/customer/quizzes', {
        customerToken: tok,
      });
      setQuizzes(qData.questions);
    } catch {
      if (localStorage.getItem(CUSTOMER_TOKEN_KEY) === tok) {
        localStorage.removeItem(CUSTOMER_TOKEN_KEY);
        setCustomerToken(null);
        setSessionData(null);
      }
    }
  }, []);

  useEffect(() => {
    if (extractQrPayloadFromSearch(searchParams)) return;
    void loadSessionAndMenu(customerToken);
  }, [customerToken, loadSessionAndMenu, searchParams]);

  const handleQrDecoded = useCallback(async (decodedText: string) => {
    setBannerError('');
    setBannerInfo('');
    setLoading(true);
    try {
      const existingToken = localStorage.getItem(CUSTOMER_TOKEN_KEY);
      const res = await apiFetch<{
        sessionId: number;
        status: string;
        token: string;
      }>('/api/customer/qr/verify', {
        method: 'POST',
        customerToken: existingToken,
        body: JSON.stringify({ qrPayload: decodedText }),
      });
      const prevSessionId = sessionData?.session.id;
      localStorage.setItem(CUSTOMER_TOKEN_KEY, res.token);
      if (prevSessionId && prevSessionId !== res.sessionId) {
        setSessionData(null);
        setCart([]);
        setReviewOpen(false);
        setFeedbackSubmitted(false);
      }
      setCustomerToken(res.token);
      setShowReadyPopup(
        res.status === 'PENDING_VERIFICATION' && readyPopupHandledSessionIdRef.current !== res.sessionId
      );
      setVerificationRequested(false);
      await loadSessionAndMenu(res.token);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Invalid QR code');
    } finally {
      setLoading(false);
    }
  }, [loadSessionAndMenu, sessionData?.session.id]);

  useEffect(() => {
    const incomingQr = extractQrPayloadFromSearch(searchParams);
    if (incomingQr && handledUrlQrRef.current !== incomingQr) {
      handledUrlQrRef.current = incomingQr;
      setSearchParams({}, { replace: true });
      void handleQrDecoded(incomingQr);
    }
  }, [searchParams, setSearchParams, handleQrDecoded]);

  useEffect(() => {
    if (!customerToken) return;
    const socket = createSocketConnection({ customerToken });

    socket.on('connect', () => {
      setSocketConnected(true);
      socket.emit('join:customer-session', customerToken);
      void loadSessionAndMenu(customerToken);
    });
    socket.on('disconnect', () => setSocketConnected(false));

    const syncNow = () => {
      void loadSessionAndMenu(customerToken);
    };

    socket.on('session:otp_issued', () => {
      setShowReadyPopup(false);
      setBannerInfo('Your waiter verified your table! Enter the 6-digit OTP shared by your waiter.');
      syncNow();
    });
    socket.on('session:verified', () => {
      setShowReadyPopup(false);
      setBannerInfo('Table verified! Welcome to the menu.');
      syncNow();
    });
    socket.on('session:rejected', () => {
      setBannerError('Verification request was declined by floor staff.');
      syncNow();
    });
    socket.on('order:created', syncNow);
    socket.on('order:updated', (payload: { status?: string; orderId?: number }) => {
      if (payload?.status) {
        setBannerInfo(`Order #${payload.orderId} is now ${payload.status}.`);
      }
      syncNow();
    });
    socket.on('bill:updated', syncNow);
    socket.on('payment:verified', () => {
      setBannerInfo('Payment verified! Thank you for dining with us.');
      syncNow();
    });

    return () => {
      socket.disconnect();
    };
  }, [customerToken, loadSessionAndMenu]);

  const handleDismissReadyPopup = () => {
    readyPopupHandledSessionIdRef.current = sessionData?.session.id ?? null;
    setShowReadyPopup(false);
  };

  const handleRequestVerification = async () => {
    if (!customerToken || verificationInFlightRef.current || verificationRequested) return;
    verificationInFlightRef.current = true;
    setBannerError('');
    setLoading(true);
    try {
      const res = await apiFetch<{ sessionId?: number; status?: string }>(
        '/api/customer/request-verification',
        {
          method: 'POST',
          customerToken,
        }
      );
      readyPopupHandledSessionIdRef.current = res.sessionId ?? sessionData?.session.id ?? null;
      setVerificationRequested(true);
      setShowReadyPopup(false);
      setBannerInfo('Request sent to your waiter. They will verify your table and share an OTP.');
      await loadSessionAndMenu(customerToken);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Failed to request verification');
    } finally {
      verificationInFlightRef.current = false;
      setLoading(false);
    }
  };

  const handleVerifyOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!customerToken) return;
    setBannerError('');
    setLoading(true);
    try {
      const res = await apiFetch<{ verified: boolean; status: string; token?: string }>('/api/customer/verify-otp', {
        method: 'POST',
        customerToken,
        body: JSON.stringify({ otp: otpInput.trim() }),
      });
      setOtpInput('');
      if (res.token) {
        localStorage.setItem(CUSTOMER_TOKEN_KEY, res.token);
        setCustomerToken(res.token);
      }
      setBannerInfo('OTP verified! Make your selection.');
      await loadSessionAndMenu(res.token ?? customerToken);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'OTP verification failed');
    } finally {
      setLoading(false);
    }
  };

  const filteredMenu = useMemo(() => {
    let list = [...menuItems];
    if (dietFilter !== 'ALL') {
      list = list.filter((i) => i.diet_type === dietFilter);
    }
    if (categoryFilter !== 'ALL') {
      list = list.filter((i) => i.category_id === categoryFilter);
    }
    if (searchText.trim()) {
      const q = searchText.toLowerCase();
      list = list.filter(
        (i) =>
          i.name.toLowerCase().includes(q) ||
          i.description.toLowerCase().includes(q) ||
          i.category_name.toLowerCase().includes(q)
      );
    }
    if (sortBy === 'rating') {
      list.sort((a, b) => b.avg_rating - a.avg_rating || b.rating_count - a.rating_count);
    } else if (sortBy === 'price_asc') {
      list.sort((a, b) => a.price_cents - b.price_cents);
    } else {
      list.sort((a, b) => b.price_cents - a.price_cents);
    }
    return list;
  }, [menuItems, dietFilter, categoryFilter, searchText, sortBy]);

  const hotDeals = useMemo(
    () => menuItems.filter((i) => i.is_available === 1 && (i.is_combo === 1 || i.avg_rating >= 4.5)).slice(0, 5),
    [menuItems]
  );

  const commitAddToCart = async (
    item: MenuItem,
    customization?: { spiceLevel?: string; selectedOptions?: string[]; customNote?: string },
    skipComboPopup = false
  ) => {
    if (item.is_available !== 1) return;
    setLastSelectedFoodId(item.id);
    const instruction = buildInstructionString(
      customization?.spiceLevel,
      customization?.selectedOptions,
      customization?.customNote
    );

    const nextCartIds = Array.from(new Set([...cart.map((c) => c.item.id), item.id]));
    setCart((prev) => {
      const existing = prev.find((c) => c.item.id === item.id);
      if (existing) {
        return prev.map((c) =>
          c.item.id === item.id
            ? {
                ...c,
                quantity: c.quantity + 1,
                instruction: instruction || c.instruction,
                spiceLevel: customization?.spiceLevel ?? c.spiceLevel,
                selectedOptions: customization?.selectedOptions ?? c.selectedOptions,
                customNote: customization?.customNote ?? c.customNote,
              }
            : c
        );
      }
      return [
        ...prev,
        {
          item,
          quantity: 1,
          instruction,
          spiceLevel: customization?.spiceLevel,
          selectedOptions: customization?.selectedOptions,
          customNote: customization?.customNote,
        },
      ];
    });

    if (
      !skipComboPopup &&
      !comboDismissed &&
      !comboPromptedIds.includes(item.id) &&
      item.is_combo !== 1 &&
      customerToken
    ) {
      setComboPromptedIds((prev) => [...prev, item.id]);
      try {
        const comboRes = await apiFetch<{
          primaryItem: { id: number; name: string; price_cents: number };
          suggestedItems: MenuItem[];
          suggestedTotalCents: number;
          combinedTotalCents: number;
        }>('/api/customer/combinations', {
          method: 'POST',
          customerToken,
          body: JSON.stringify({
            primaryFoodItemId: item.id,
            cartFoodItemIds: nextCartIds,
          }),
        });
        if (comboRes.suggestedItems.length > 0) {
          setComboModal(comboRes);
        }
      } catch {
        // non-blocking suggestion popup
      }
    }
  };

  const openCustomizeOrAdd = (item: MenuItem) => {
    if (item.is_available !== 1) return;
    const cfg = item.customizationConfig;
    const hasCustom = Boolean(cfg && (cfg.spiceLevels.length > 0 || cfg.options.length > 0));
    if (!hasCustom) {
      void commitAddToCart(item);
      return;
    }
    const existing = cart.find((c) => c.item.id === item.id);
    setCustomSpice(existing?.spiceLevel ?? cfg?.spiceLevels[1] ?? cfg?.spiceLevels[0] ?? '');
    setCustomOptions(existing?.selectedOptions ?? []);
    setCustomNote(existing?.customNote ?? '');
    setCustomizingItem(item);
  };

  const addToCart = (item: MenuItem) => {
    openCustomizeOrAdd(item);
  };

  const handleAddCombination = () => {
    if (!comboModal) return;
    setCart((prev) => {
      const next = [...prev];
      for (const sItem of comboModal.suggestedItems) {
        if (sItem.is_available !== 1) continue;
        if (!next.some((c) => c.item.id === sItem.id)) {
          next.push({ item: sItem, quantity: 1, instruction: '' });
        }
      }
      return next;
    });
    setComboModal(null);
    setBannerInfo('Suggested combination items added to your cart!');
  };

  const handleFetchAiRecommendations = async () => {
    if (!customerToken) return;
    setAiError('');
    setAiLoading(true);
    try {
      const res = await apiFetch<{ recommendations: Array<{ item: MenuItem; reason: string }> }>(
        '/api/customer/ai-recommendations',
        {
          method: 'POST',
          customerToken,
          body: JSON.stringify({
            selectedFoodItemId: lastSelectedFoodId ?? cart[0]?.item.id,
            preferredDiet: dietFilter,
            preferenceNote: aiPreferenceNote.trim() || undefined,
            cartFoodItemIds: cart.map((c) => c.item.id),
          }),
        }
      );
      setAiRecs(res.recommendations);
    } catch (err) {
      setAiRecs([]);
      setAiError(err instanceof Error ? err.message : 'AI food recommendations unavailable');
    } finally {
      setAiLoading(false);
    }
  };

  const updateCartQty = (itemId: number, delta: number) => {
    setCart((prev) =>
      prev
        .map((c) => (c.item.id === itemId ? { ...c, quantity: c.quantity + delta } : c))
        .filter((c) => c.quantity > 0)
    );
  };

  const updateCartInstruction = (itemId: number, instruction: string) => {
    setCart((prev) => prev.map((c) => (c.item.id === itemId ? { ...c, instruction } : c)));
  };

  const cartSubtotal = cart.reduce((sum, c) => sum + c.item.price_cents * c.quantity, 0);
  const selectedOffer = offers.find((o) => o.id === selectedOfferId);
  const cartDiscount = useMemo(() => {
    if (!selectedOffer || cartSubtotal < selectedOffer.min_order_cents) return 0;
    if (selectedOffer.food_item_id && !cart.some((c) => c.item.id === selectedOffer.food_item_id)) {
      return 0;
    }
    if (selectedOffer.offer_type === 'PERCENT_DISCOUNT') {
      return Math.round((cartSubtotal * selectedOffer.discount_percent) / 100);
    }
    return Math.min(cartSubtotal, selectedOffer.discount_cents);
  }, [selectedOffer, cartSubtotal, cart]);
  const taxRate = sessionData?.session.tax_rate ?? 0.05;
  const cartTax = Math.round(Math.max(0, cartSubtotal - cartDiscount) * taxRate);
  const cartTotal = Math.max(0, cartSubtotal - cartDiscount) + cartTax;
  const cartItemCount = cart.reduce((s, c) => s + c.quantity, 0);

  const handleConfirmOrder = async () => {
    if (!customerToken || cart.length === 0) return;
    setBannerError('');
    setLoading(true);
    try {
      await apiFetch('/api/customer/orders', {
        method: 'POST',
        customerToken,
        body: JSON.stringify({
          idempotencyKey: pendingOrderKey,
          priority: 'NORMAL',
          guestName: guestNameInput.trim() || undefined,
          orderNote: orderNote.trim() || undefined,
          offerId: cartDiscount > 0 ? selectedOfferId : undefined,
          items: cart.map((c) => ({
            foodItemId: c.item.id,
            quantity: c.quantity,
            instruction: c.instruction.trim() || undefined,
          })),
        }),
      });
      setCart([]);
      setOrderNote('');
      setSelectedOfferId(undefined);
      setPendingOrderKey(newIdempotencyKey('ord'));
      setReviewOpen(false);
      setActiveTab('orders');
      setBannerInfo('Order confirmed and sent to the kitchen!');
      await loadSessionAndMenu(customerToken);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Failed to place order');
    } finally {
      setLoading(false);
    }
  };

  const handleRequestBill = async () => {
    if (!customerToken) return;
    setBannerError('');
    setPaymentMessage('');
    setUpiIntent(null);
    setLoading(true);
    try {
      await apiFetch('/api/customer/bill/request', {
        method: 'POST',
        customerToken,
      });
      setPaymentMessage('Bill requested! Your waiter has been notified.');
      await loadSessionAndMenu(customerToken);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Could not request bill');
    } finally {
      setLoading(false);
    }
  };

  const handleOnlinePayment = async (method: 'UPI' | 'PHONEPE') => {
    if (!sessionData?.bill) return;
    setBannerError('');
    setPaymentMessage('');
    setUpiIntent(null);
    setLoading(true);
    try {
      const res = await apiFetch<{
        status: string;
        redirectUrl?: string;
        upiUri?: string;
        message?: string;
      }>('/api/payments/online/initiate', {
        method: 'POST',
        customerToken,
        body: JSON.stringify({
          billId: sessionData.bill.id,
          method,
          idempotencyKey: newIdempotencyKey(`pay-${method.toLowerCase()}`),
        }),
      });
      if (res.redirectUrl) {
        window.location.href = res.redirectUrl;
        return;
      }
      if (res.upiUri) {
        const qrDataUrl = await QRCode.toDataURL(res.upiUri, { width: 220, margin: 1 });
        setUpiIntent({ uri: res.upiUri, qrDataUrl });
      }
      setPaymentMessage(res.message ?? `${method} initiated (${res.status}).`);
      await loadSessionAndMenu(customerToken);
    } catch (err) {
      setPaymentMessage('');
      setBannerError(err instanceof Error ? err.message : `${method} initiation failed`);
    } finally {
      setLoading(false);
    }
  };

  const orderedFoodItems = useMemo(() => {
    const map = new Map<number, string>();
    for (const o of sessionData?.orders ?? []) {
      for (const item of o.items) {
        map.set(item.food_item_id, item.item_name_snapshot);
      }
    }
    return Array.from(map.entries()).map(([id, name]) => ({ id, name }));
  }, [sessionData]);

  const handleSubmitFeedback = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!customerToken) return;
    setBannerError('');
    setLoading(true);
    try {
      const tipCents = Math.max(0, Math.round(Number(tipRupees || 0) * 100));
      await apiFetch('/api/customer/reviews', {
        method: 'POST',
        customerToken,
        body: JSON.stringify({
          overallRating,
          comment: feedbackComment,
          suggestion: feedbackSuggestion,
          tipCents,
          itemRatings: Object.entries(itemRatings).map(([foodItemId, rating]) => ({
            foodItemId: Number(foodItemId),
            rating,
          })),
        }),
      });
      setFeedbackSubmitted(true);
      setBannerInfo('Feedback & tip saved! Thank you.');
      await loadSessionAndMenu(customerToken);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Failed to submit feedback');
    } finally {
      setLoading(false);
    }
  };

  const resetTableSession = async () => {
    const activeToken = customerToken;
    try {
      if (activeToken) {
        await apiFetch('/api/customer/logout', {
          method: 'POST',
          customerToken: activeToken,
        });
      }
    } catch {
      // Ignore errors if session already expired, closed, or revoked
    } finally {
      handledUrlQrRef.current = null;
      readyPopupHandledSessionIdRef.current = null;
      verificationInFlightRef.current = false;
      localStorage.removeItem(CUSTOMER_TOKEN_KEY);
      setCustomerToken(null);
      setSessionData(null);
      setShowReadyPopup(false);
      setVerificationRequested(false);
      setCart([]);
      setReviewOpen(false);
      setBannerError('');
      setBannerInfo('');
    }
  };

  // SCREEN 1 (Reference 2): Dark Atmospheric QR Scanner
  if (!customerToken || !sessionData) {
    return (
      <div className="min-h-screen bg-gradient-to-b from-stone-900 via-stone-950 to-stone-900 text-white flex flex-col max-w-md mx-auto">
        <header className="px-5 pt-5 pb-3 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Link to="/" className="p-1.5 rounded-full bg-white/10 hover:bg-white/20">
              <ArrowLeft className="w-4 h-4" />
            </Link>
            <span className="font-extrabold italic text-base tracking-tight text-white">Saffron!</span>
          </div>
          <StepDots step={1} />
        </header>

        <main className="px-5 pt-4 pb-8 space-y-5 flex-1 flex flex-col justify-center">
          <div className="text-center space-y-1.5">
            <h1 className="text-2xl font-extrabold tracking-tight">Welcome to Saffron!</h1>
            <p className="text-xs text-stone-300 max-w-xs mx-auto">
              Scan the QR code on your table to start ordering. Enjoy our restaurant!
            </p>
          </div>

          {bannerError && (
            <div className="p-3 rounded-2xl bg-rose-950/80 border border-rose-500/40 text-rose-200 text-xs flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{bannerError}</span>
            </div>
          )}

          <QrCameraScanner onScanSuccess={(txt) => void handleQrDecoded(txt)} disabled={loading} />
        </main>
      </div>
    );
  }

  const { session } = sessionData;
  const currency = session.currency || 'INR';
  const isVerified =
    session.status === 'VERIFIED' || session.status === 'BILL_REQUESTED' || session.status === 'CLOSED';

  // STEP 2: Waiter Physical Verification & OTP Gate
  if (!isVerified) {
    return (
      <div className="min-h-screen bg-white flex flex-col max-w-md mx-auto border-x border-stone-200">
        <header className="px-5 py-4 border-b border-stone-100 flex items-center justify-between">
          <div>
            <div className="font-extrabold italic text-rose-600 text-base">Saffron!</div>
            <p className="text-xs text-stone-500 font-semibold">Table {session.table_number}</p>
          </div>
          <button
            type="button"
            onClick={() => void resetTableSession()}
            className="px-3 py-1 rounded-full bg-rose-50 text-rose-600 text-xs font-bold cursor-pointer"
          >
            Scan Again
          </button>
        </header>

        <main className="p-5 flex-1 flex flex-col justify-center space-y-5">
          {bannerError && (
            <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{bannerError}</span>
            </div>
          )}
          {bannerInfo && (
            <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs">
              {bannerInfo}
            </div>
          )}

          {session.status === 'REJECTED' ? (
            <div className="bg-white rounded-3xl border border-rose-200 p-6 text-center space-y-3 shadow-sm">
              <AlertCircle className="w-10 h-10 text-rose-600 mx-auto" />
              <h2 className="font-bold text-lg text-rose-700">Verification Declined</h2>
              <p className="text-xs text-stone-600">
                The waiter could not confirm presence at Table {session.table_number}. Please speak with floor staff or rescan.
              </p>
              <button
                type="button"
                onClick={() => void resetTableSession()}
                className="w-full py-3 rounded-full bg-rose-600 text-white text-sm font-bold cursor-pointer"
              >
                Scan QR Again
              </button>
            </div>
          ) : (
            <div className="bg-white rounded-3xl border border-stone-200 p-6 shadow-sm space-y-5">
              <div className="text-center">
                <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-rose-50 text-rose-600 text-xs font-bold">
                  <ShieldCheck className="w-3.5 h-3.5" /> Table {session.table_number}
                </span>
                <h2 className="mt-3 text-xl font-extrabold">
                  {session.status === 'OTP_SENT' ? 'Enter Table OTP' : 'Ready to Order?'}
                </h2>
                <p className="text-xs text-stone-500 mt-1">
                  {session.status === 'OTP_SENT'
                    ? 'Your waiter has generated a 6-digit expiring OTP. Enter it below to unlock the menu.'
                    : 'Notify your waiter so they can confirm your table and share an OTP.'}
                </p>
              </div>

              {session.status === 'PENDING_VERIFICATION' && (
                <button
                  type="button"
                  onClick={() => void handleRequestVerification()}
                  disabled={loading || verificationRequested}
                  className="w-full py-3.5 rounded-full bg-rose-600 hover:bg-rose-700 text-white font-bold text-sm shadow transition cursor-pointer disabled:opacity-50"
                >
                  {verificationRequested ? 'Verification Request Sent' : 'Accept & Request Waiter Verification'}
                </button>
              )}

              <form onSubmit={handleVerifyOtp} className="space-y-3 pt-2 border-t border-stone-100">
                <label className="block text-xs font-semibold text-stone-700">6-Digit OTP</label>
                <input
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  value={otpInput}
                  onChange={(e) => setOtpInput(e.target.value.replace(/\D/g, ''))}
                  placeholder="••••••"
                  className="w-full text-center tracking-[0.4em] text-xl font-bold py-3 rounded-2xl border border-stone-300 focus:outline-none focus:ring-2 focus:ring-rose-500"
                />
                <button
                  type="submit"
                  disabled={loading || otpInput.length !== 6}
                  className="w-full py-3 rounded-full bg-stone-900 hover:bg-stone-800 text-white font-bold text-sm disabled:opacity-40 cursor-pointer"
                >
                  Unlock Menu
                </button>
              </form>
            </div>
          )}

          {showReadyPopup && session.status === 'PENDING_VERIFICATION' && (
            <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
              <div className="w-full max-w-sm bg-white rounded-3xl p-6 shadow-2xl space-y-4">
                <div className="w-12 h-12 rounded-2xl bg-rose-100 text-rose-600 flex items-center justify-center">
                  <Utensils className="w-6 h-6" />
                </div>
                <div>
                  <h3 className="text-lg font-extrabold">Ready to Order at Table {session.table_number}?</h3>
                  <p className="text-xs text-stone-600 mt-1">
                    Confirm to notify your waiter at {session.restaurant_name}. They will verify your table and provide an OTP.
                  </p>
                </div>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={handleDismissReadyPopup}
                    className="flex-1 py-2.5 rounded-full border border-stone-300 text-xs font-semibold text-stone-700 cursor-pointer"
                  >
                    Later
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleRequestVerification()}
                    disabled={loading || verificationRequested}
                    className="flex-1 py-2.5 rounded-full bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
                  >
                    Yes, Ready!
                  </button>
                </div>
              </div>
            </div>
          )}
        </main>
      </div>
    );
  }

  const ORDER_STEPS = ['PLACED', 'PREPARING', 'READY', 'SERVED'] as const;
  const stepLabel = (s: string) =>
    s === 'PLACED' || s === 'ACCEPTED'
      ? 'Order Placed'
      : s === 'PREPARING'
      ? 'Preparing'
      : s === 'READY'
      ? 'Ready'
      : 'Served';

  // SCREEN 3 (Reference 2): Review & Order!
  if (reviewOpen) {
    return (
      <div className="min-h-screen bg-stone-50 max-w-md mx-auto border-x border-stone-200 flex flex-col justify-between pb-6">
        <div>
          <header className="bg-white px-4 py-4 flex items-center justify-between border-b border-stone-100">
            <button
              type="button"
              onClick={() => setReviewOpen(false)}
              className="p-2 rounded-full hover:bg-stone-100 cursor-pointer"
            >
              <ArrowLeft className="w-5 h-5" />
            </button>
            <StepDots step={3} />
          </header>

          <div className="p-4 space-y-4">
            <h1 className="text-2xl font-extrabold text-stone-900">Review &amp; Order!</h1>

            {bannerError && (
              <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs">
                {bannerError}
              </div>
            )}

            <div className="bg-white rounded-2xl border border-stone-200 px-4 py-3 flex items-center justify-between text-xs">
              <span className="text-stone-500">You&apos;re in table</span>
              <span className="font-bold text-stone-900">Table {session.table_number}</span>
            </div>

            <div className="bg-white rounded-2xl border border-stone-200 px-4 py-2.5 flex items-center justify-between text-xs gap-2">
              <span className="text-stone-500 shrink-0">Your name</span>
              <input
                type="text"
                value={guestNameInput}
                onChange={(e) => setGuestNameInput(e.target.value)}
                className="text-right font-bold text-stone-900 focus:outline-none bg-transparent"
              />
            </div>

            <div className="space-y-2.5">
              <h2 className="text-sm font-bold text-stone-900">Your order</h2>
              {cart.map((c) => (
                <div key={c.item.id} className="bg-white rounded-2xl border border-stone-200 p-3 space-y-2">
                  <div className="flex items-center gap-3">
                    <img
                      src={resolveAssetUrl(c.item.image_url)}
                      alt={c.item.name}
                      className="w-14 h-14 rounded-xl object-cover bg-stone-100 shrink-0"
                    />
                    <div className="flex-1 min-w-0">
                      <div className="font-bold text-sm text-stone-900 truncate">{c.item.name}</div>
                      <div className="flex items-center gap-2 mt-0.5">
                        <input
                          type="text"
                          value={c.instruction}
                          onChange={(e) => updateCartInstruction(c.item.id, e.target.value)}
                          placeholder="Add prep note (e.g. less spicy, no onions)"
                          className="flex-1 text-[11px] text-rose-700 placeholder:text-stone-400 focus:outline-none"
                        />
                        {c.item.customizationConfig &&
                          (c.item.customizationConfig.spiceLevels.length > 0 ||
                            c.item.customizationConfig.options.length > 0) && (
                            <button
                              type="button"
                              onClick={() => openCustomizeOrAdd(c.item)}
                              className="text-[10px] font-bold text-rose-600 underline shrink-0 cursor-pointer"
                            >
                              Customize
                            </button>
                          )}
                      </div>
                      <div className="font-extrabold text-sm text-stone-900 mt-1">
                        {formatMoney(c.item.price_cents, currency)}
                      </div>
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => updateCartQty(c.item.id, -1)}
                        className="w-7 h-7 rounded-full border border-stone-200 flex items-center justify-center cursor-pointer"
                      >
                        <Minus className="w-3 h-3" />
                      </button>
                      <span className="text-xs font-bold">{c.quantity}</span>
                      <button
                        type="button"
                        onClick={() => updateCartQty(c.item.id, 1)}
                        className="w-7 h-7 rounded-full border border-stone-200 flex items-center justify-center cursor-pointer"
                      >
                        <Plus className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => updateCartQty(c.item.id, -c.quantity)}
                        className="p-1 text-stone-400 hover:text-rose-600 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>

            {offers.length > 0 && (
              <select
                value={selectedOfferId ?? ''}
                onChange={(e) => setSelectedOfferId(e.target.value ? Number(e.target.value) : undefined)}
                className="w-full rounded-2xl border border-stone-200 bg-white px-4 py-2.5 text-xs font-semibold"
              >
                <option value="">Apply an offer (optional)</option>
                {offers.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.title}
                  </option>
                ))}
              </select>
            )}

            <input
              type="text"
              value={orderNote}
              onChange={(e) => setOrderNote(e.target.value)}
              placeholder="General kitchen instructions..."
              className="w-full rounded-2xl border border-stone-200 bg-white px-4 py-2.5 text-xs"
            />
          </div>
        </div>

        {/* Bottom Details + Crimson Order! Button */}
        <div className="bg-white rounded-t-3xl border-t border-stone-200 px-5 pt-4 space-y-3">
          <button
            type="button"
            onClick={() => setDetailsExpanded((v) => !v)}
            className="w-full flex items-center justify-between text-sm font-bold cursor-pointer"
          >
            <span>Details</span>
            <span className="text-xs text-stone-400">{detailsExpanded ? '▲' : '▼'}</span>
          </button>

          {detailsExpanded && (
            <div className="space-y-1.5 text-xs text-stone-500">
              <div className="flex justify-between">
                <span>Total item(s)</span>
                <span className="font-semibold text-stone-800">{cartItemCount}</span>
              </div>
              <div className="flex justify-between">
                <span>Subtotal</span>
                <span className="font-semibold text-stone-800">{formatMoney(cartSubtotal, currency)}</span>
              </div>
              {cartDiscount > 0 && (
                <div className="flex justify-between text-emerald-700 font-semibold">
                  <span>Offer Discount</span>
                  <span>-{formatMoney(cartDiscount, currency)}</span>
                </div>
              )}
              <div className="flex justify-between">
                <span>Tax ({Math.round(taxRate * 100)}%)</span>
                <span className="font-semibold text-stone-800">{formatMoney(cartTax, currency)}</span>
              </div>
              <div className="flex justify-between text-sm font-extrabold text-stone-900 pt-1.5 border-t border-stone-100">
                <span>Total</span>
                <span>{formatMoney(cartTotal, currency)}</span>
              </div>
            </div>
          )}

          <button
            type="button"
            onClick={() => void handleConfirmOrder()}
            disabled={loading || cart.length === 0}
            className="w-full py-3.5 rounded-full bg-rose-600 hover:bg-rose-700 text-white font-bold text-sm shadow-lg cursor-pointer disabled:opacity-50"
          >
            {loading ? 'Sending Order...' : 'Order!'}
          </button>
        </div>
      </div>
    );
  }

  // SCREEN 2 (Reference 2): Make Your Selection! + Tracker / Bill / Feedback / Quiz
  return (
    <div className="min-h-screen bg-stone-50 pb-24 max-w-md mx-auto border-x border-stone-200">
      <header className="sticky top-0 z-30 bg-white border-b border-stone-100 px-4 pt-3.5 pb-2.5">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="font-extrabold italic text-rose-600 text-base">Saffron!</span>
            {socketConnected ? (
              <Wifi className="w-3.5 h-3.5 text-emerald-600" />
            ) : (
              <WifiOff className="w-3.5 h-3.5 text-amber-500" />
            )}
          </div>
          <div className="flex items-center gap-2">
            <StepDots step={2} />
            <button
              type="button"
              onClick={() => setActiveTab('quiz')}
              className="px-2.5 py-1 rounded-full bg-rose-50 text-rose-600 text-[11px] font-bold flex items-center gap-1 cursor-pointer"
            >
              <Gamepad2 className="w-3 h-3" /> Quiz
            </button>
          </div>
        </div>

        {/* Navigation Pills */}
        <div className="mt-3 grid grid-cols-4 gap-1.5">
          {[
            { id: 'menu', label: 'Menu', icon: Utensils },
            { id: 'orders', label: `Track (${sessionData.orders.length})`, icon: ChefHat },
            { id: 'bill', label: 'Bill & Pay', icon: Receipt },
            { id: 'feedback', label: 'Rate', icon: Star },
          ].map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id as typeof activeTab)}
                className={`py-2 px-1 rounded-xl text-[11px] font-bold flex items-center justify-center gap-1 transition cursor-pointer ${
                  active
                    ? 'bg-rose-600 text-white shadow-sm'
                    : 'bg-stone-100 text-stone-600 hover:bg-stone-200'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                {tab.label}
              </button>
            );
          })}
        </div>
      </header>

      <div className="px-4 pt-3 space-y-2">
        {bannerError && (
          <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs flex items-start gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{bannerError}</span>
          </div>
        )}
        {bannerInfo && (
          <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs flex items-center justify-between gap-2">
            <span>{bannerInfo}</span>
            <button type="button" onClick={() => setBannerInfo('')} className="font-bold cursor-pointer">
              ×
            </button>
          </div>
        )}
      </div>

      {/* TAB 1: MENU (Reference 2 Make Your Selection!) */}
      {activeTab === 'menu' && (
        <main className="p-4 space-y-4">
          <div>
            <h1 className="text-2xl font-extrabold text-stone-900">Make Your Selection!</h1>
            <div className="mt-2.5 bg-white rounded-2xl border border-stone-200 px-3.5 py-2.5 flex items-center justify-between">
              <div>
                <div className="text-[11px] text-stone-400">You&apos;re in table</div>
                <div className="font-extrabold text-sm text-stone-900">Table {session.table_number}</div>
              </div>
              <button
                type="button"
                onClick={() => void resetTableSession()}
                className="px-3 py-1.5 rounded-xl bg-rose-50 text-rose-600 text-xs font-bold flex items-center gap-1 cursor-pointer"
              >
                Scan Again <QrCode className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {/* Hot Deals Now! Horizontal Cards */}
          {hotDeals.length > 0 && (
            <section className="space-y-2">
              <div className="flex items-center justify-between">
                <h2 className="font-extrabold text-sm text-stone-900">Hot Deals Now!</h2>
                {offers[0] && (
                  <span className="text-[11px] font-bold text-rose-600">{offers[0].title}</span>
                )}
              </div>
              <div className="flex gap-3 overflow-x-auto pb-1">
                {hotDeals.map((item) => (
                  <div
                    key={item.id}
                    className="w-40 shrink-0 bg-white rounded-2xl border border-stone-200 p-2 space-y-2"
                  >
                    <div className="relative">
                      <img
                        src={resolveAssetUrl(item.image_url)}
                        alt={item.name}
                        className="w-full h-24 rounded-xl object-cover bg-stone-100"
                      />
                      <span className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded-full bg-white/95 text-[10px] font-bold flex items-center gap-0.5 shadow-2xs">
                        <Star className="w-2.5 h-2.5 fill-rose-600 text-rose-600" />
                        {item.avg_rating > 0 ? item.avg_rating.toFixed(1) : '4.5'}
                      </span>
                    </div>
                    <div className="px-0.5">
                      <div className="font-bold text-xs text-stone-900 truncate">{item.name}</div>
                      <div className="flex items-center justify-between mt-1.5">
                        <span className="font-extrabold text-sm text-stone-900">
                          {formatMoney(item.price_cents, currency)}
                        </span>
                        <button
                          type="button"
                          disabled={session.status === 'CLOSED'}
                          onClick={() => addToCart(item)}
                          className="w-7 h-7 rounded-full bg-rose-600 hover:bg-rose-700 text-white flex items-center justify-center cursor-pointer disabled:opacity-40"
                        >
                          <Plus className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* AI Food Recommendations Card */}
          <section className="bg-white rounded-2xl border border-stone-200 p-3.5 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Sparkles className="w-4 h-4 text-rose-600" />
                <h2 className="font-extrabold text-xs text-stone-900">AI Dish Picks</h2>
              </div>
              <button
                type="button"
                disabled={aiLoading}
                onClick={() => void handleFetchAiRecommendations()}
                className="px-3 py-1 rounded-full bg-rose-600 hover:bg-rose-700 text-white text-[11px] font-bold cursor-pointer disabled:opacity-50"
              >
                {aiLoading ? 'Thinking...' : 'Recommend'}
              </button>
            </div>
            <input
              type="text"
              value={aiPreferenceNote}
              onChange={(e) => setAiPreferenceNote(e.target.value)}
              placeholder="Optional craving (e.g. spicy starter, light veg, refreshing drink)"
              className="w-full rounded-xl border border-stone-200 px-3 py-1.5 text-[11px] focus:outline-none focus:ring-1 focus:ring-rose-500"
            />
            {sessionData.integrations?.aiRecommendations?.configured === false && !aiError && (
              <p className="text-[11px] text-stone-500">
                AI recommendations unavailable until <code className="bg-stone-100 px-1 rounded">GEMINI_API_KEY</code> is configured on the server.
              </p>
            )}
            {aiError && (
              <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-[11px]">
                {aiError}
              </div>
            )}
            {aiRecs.length > 0 && (
              <div className="space-y-2 pt-1">
                {aiRecs.map((rec) => (
                  <div
                    key={rec.item.id}
                    className="flex items-center justify-between gap-2 p-2 rounded-xl bg-rose-50/60 border border-rose-100"
                  >
                    <div className="min-w-0">
                      <div className="font-bold text-xs text-stone-900 truncate">
                        {rec.item.name} • {formatMoney(rec.item.price_cents, currency)}
                      </div>
                      <p className="text-[10px] text-stone-600">{rec.reason}</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => addToCart(rec.item)}
                      className="px-2.5 py-1 rounded-full bg-rose-600 text-white text-[11px] font-bold shrink-0 cursor-pointer"
                    >
                      + Add
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Menu Search & Filter */}
          <section className="space-y-2.5">
            <div className="flex items-center justify-between">
              <h2 className="font-extrabold text-sm text-stone-900">Menu</h2>
              <button
                type="button"
                onClick={() => {
                  setDietFilter('ALL');
                  setCategoryFilter('ALL');
                  setSearchText('');
                }}
                className="text-xs font-bold text-rose-600 cursor-pointer"
              >
                View All
              </button>
            </div>

            <div className="flex gap-2">
              <div className="relative flex-1">
                <Search className="w-4 h-4 text-stone-400 absolute left-3 top-2.5" />
                <input
                  type="text"
                  value={searchText}
                  onChange={(e) => setSearchText(e.target.value)}
                  placeholder="Search menu"
                  className="w-full pl-9 pr-3 py-2 rounded-full bg-white border border-stone-200 text-xs focus:outline-none focus:ring-2 focus:ring-rose-500"
                />
              </div>
              <button
                type="button"
                onClick={() => setFiltersOpen((v) => !v)}
                className="w-9 h-9 rounded-full bg-white border border-stone-200 flex items-center justify-center text-rose-600 cursor-pointer"
              >
                <SlidersHorizontal className="w-4 h-4" />
              </button>
            </div>

            {filtersOpen && (
              <div className="p-3 rounded-2xl bg-white border border-stone-200 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex gap-1.5">
                    {(['ALL', 'VEG', 'NON_VEG'] as const).map((d) => (
                      <button
                        key={d}
                        type="button"
                        onClick={() => setDietFilter(d)}
                        className={`px-3 py-1 rounded-full text-[11px] font-bold cursor-pointer ${
                          dietFilter === d ? 'bg-rose-600 text-white' : 'bg-stone-100 text-stone-700'
                        }`}
                      >
                        {d === 'ALL' ? 'All' : d === 'VEG' ? 'Veg' : 'Non-Veg'}
                      </button>
                    ))}
                  </div>
                  <select
                    value={sortBy}
                    onChange={(e) => setSortBy(e.target.value as typeof sortBy)}
                    className="px-2 py-1 rounded-xl bg-stone-100 text-[11px] font-bold"
                  >
                    <option value="rating">Top Rated</option>
                    <option value="price_asc">Price ↑</option>
                    <option value="price_desc">Price ↓</option>
                  </select>
                </div>
              </div>
            )}

            <div className="flex gap-1.5 overflow-x-auto pb-1">
              <button
                type="button"
                onClick={() => setCategoryFilter('ALL')}
                className={`px-3 py-1 rounded-full text-xs font-bold shrink-0 cursor-pointer ${
                  categoryFilter === 'ALL'
                    ? 'bg-rose-600 text-white'
                    : 'bg-white border border-stone-200 text-stone-700'
                }`}
              >
                All
              </button>
              {categories.map((cat) => (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => setCategoryFilter(cat.id)}
                  className={`px-3 py-1 rounded-full text-xs font-bold shrink-0 cursor-pointer ${
                    categoryFilter === cat.id
                      ? 'bg-rose-600 text-white'
                      : 'bg-white border border-stone-200 text-stone-700'
                  }`}
                >
                  {cat.name}
                </button>
              ))}
            </div>

            {/* 2-Column Dish Grid (Reference 2) */}
            <div className="grid grid-cols-2 gap-3">
              {filteredMenu.map((item) => {
                const unavailable = item.is_available !== 1;
                const inCart = cart.find((c) => c.item.id === item.id);

                return (
                  <div
                    key={item.id}
                    className={`bg-white rounded-2xl border border-stone-200 p-2.5 flex flex-col justify-between ${
                      unavailable ? 'opacity-60 grayscale-[45%]' : ''
                    }`}
                  >
                    <div>
                      <div className="relative">
                        <img
                          src={resolveAssetUrl(item.image_url)}
                          alt={item.name}
                          className="w-full h-24 rounded-xl object-cover bg-stone-100"
                        />
                        <span className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded-full bg-white/95 text-[10px] font-bold flex items-center gap-0.5">
                          <Star className="w-2.5 h-2.5 fill-rose-600 text-rose-600" />
                          {item.avg_rating > 0 ? item.avg_rating.toFixed(1) : 'New'}
                        </span>
                        <span
                          className={`absolute top-1.5 right-1.5 w-4 h-4 rounded bg-white flex items-center justify-center border ${
                            item.diet_type === 'VEG' ? 'border-emerald-600' : 'border-rose-600'
                          }`}
                        >
                          <span
                            className={`w-2 h-2 rounded-full ${
                              item.diet_type === 'VEG' ? 'bg-emerald-600' : 'bg-rose-600'
                            }`}
                          />
                        </span>
                      </div>

                      <h3 className="font-bold text-xs text-stone-900 mt-2 line-clamp-1">{item.name}</h3>
                      <p className="text-[10px] text-stone-500 mt-0.5 line-clamp-2">{item.description}</p>
                    </div>

                    <div className="mt-2.5 flex items-center justify-between">
                      <span className="font-extrabold text-xs text-stone-900">
                        {formatMoney(item.price_cents, currency)}
                      </span>

                      {unavailable ? (
                        <span className="px-2 py-0.5 rounded-full bg-stone-200 text-stone-600 text-[10px] font-bold">
                          Unavailable
                        </span>
                      ) : inCart ? (
                        <div className="flex items-center gap-1.5 bg-rose-600 text-white rounded-full px-2 py-0.5">
                          <button
                            type="button"
                            onClick={() => updateCartQty(item.id, -1)}
                            className="cursor-pointer"
                          >
                            <Minus className="w-3 h-3" />
                          </button>
                          <span className="text-[11px] font-bold">{inCart.quantity}</span>
                          <button
                            type="button"
                            onClick={() => updateCartQty(item.id, 1)}
                            className="cursor-pointer"
                          >
                            <Plus className="w-3 h-3" />
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          disabled={session.status === 'CLOSED'}
                          onClick={() => addToCart(item)}
                          className="w-7 h-7 rounded-full bg-rose-600 hover:bg-rose-700 text-white flex items-center justify-center cursor-pointer disabled:opacity-40"
                        >
                          <Plus className="w-4 h-4" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        </main>
      )}

      {/* TAB 2: TRACKER */}
      {activeTab === 'orders' && (
        <main className="p-4 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="font-extrabold text-lg">Live Order Tracker</h2>
            {session.status !== 'CLOSED' && (
              <button
                type="button"
                onClick={() => setActiveTab('menu')}
                className="text-xs font-bold text-rose-600 cursor-pointer"
              >
                + Add More Food
              </button>
            )}
          </div>

          {sessionData.orders.length === 0 ? (
            <div className="bg-white rounded-2xl border border-stone-200 p-6 text-center text-xs text-stone-500">
              No orders placed yet.
            </div>
          ) : (
            sessionData.orders.map((order) => {
              const effectiveIdx =
                order.status === 'PLACED' || order.status === 'ACCEPTED'
                  ? 0
                  : order.status === 'PREPARING'
                  ? 1
                  : order.status === 'READY'
                  ? 2
                  : 3;

              return (
                <div key={order.id} className="bg-white rounded-2xl border border-stone-200 p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <div>
                      <span className="font-bold text-sm">Order #{order.id}</span>
                      <span className="ml-2 text-[11px] text-stone-400">
                        <Clock className="w-3 h-3 inline mr-0.5" />
                        {formatTimeAgo(order.created_at)}
                      </span>
                    </div>
                    <span className="px-2.5 py-1 rounded-full bg-rose-50 text-rose-700 text-[11px] font-bold">
                      {stepLabel(order.status)}
                    </span>
                  </div>

                  <div className="grid grid-cols-4 gap-1 pt-1">
                    {ORDER_STEPS.map((st, idx) => {
                      const done = idx <= effectiveIdx;
                      return (
                        <div key={st} className="text-center">
                          <div className={`h-1.5 rounded-full ${done ? 'bg-rose-600' : 'bg-stone-200'}`} />
                          <div
                            className={`text-[10px] mt-1 font-semibold ${
                              done ? 'text-rose-700' : 'text-stone-400'
                            }`}
                          >
                            {stepLabel(st)}
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  <div className="divide-y divide-stone-100 text-xs">
                    {order.items.map((it) => (
                      <div key={it.id} className="py-1.5 flex items-start justify-between gap-2">
                        <div>
                          <span className="font-semibold">
                            {it.quantity}× {it.item_name_snapshot}
                          </span>
                          {it.instruction && (
                            <p className="text-[11px] text-rose-600">Note: {it.instruction}</p>
                          )}
                        </div>
                        <span className="font-medium text-stone-700">
                          {formatMoney(it.line_total_cents, currency)}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })
          )}

          {sessionData.orders.some((o) => o.status === 'SERVED') && session.status !== 'CLOSED' && (
            <div className="bg-emerald-50 border border-emerald-200 rounded-2xl p-4 space-y-2.5">
              <div className="text-xs font-bold text-emerald-900">
                Food served! Would you like to order more or settle the bill?
              </div>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setActiveTab('menu')}
                  className="py-2.5 rounded-full bg-white border border-emerald-300 text-emerald-900 text-xs font-bold cursor-pointer"
                >
                  + Add More Food
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab('bill')}
                  className="py-2.5 rounded-full bg-rose-600 text-white text-xs font-bold cursor-pointer"
                >
                  View Bill &amp; Pay
                </button>
              </div>
            </div>
          )}
        </main>
      )}

      {/* TAB 3: BILL & PAY */}
      {activeTab === 'bill' && (
        <main className="p-4 space-y-4">
          <h2 className="font-extrabold text-lg">Table {session.table_number} Bill</h2>

          {!sessionData.bill || sessionData.bill.total_cents === 0 ? (
            <div className="bg-white rounded-2xl border border-stone-200 p-6 text-center text-xs text-stone-500">
              Place an order to view your bill.
            </div>
          ) : (
            <div className="bg-white rounded-2xl border border-stone-200 p-4 space-y-4">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-stone-500">Bill #{sessionData.bill.id}</span>
                <span
                  className={`px-2.5 py-1 rounded-full text-[11px] font-bold ${
                    sessionData.bill.status === 'PAID'
                      ? 'bg-emerald-100 text-emerald-800'
                      : 'bg-rose-50 text-rose-700'
                  }`}
                >
                  {sessionData.bill.status}
                </span>
              </div>

              <div className="space-y-2 text-sm">
                <div className="flex justify-between text-stone-600">
                  <span>Subtotal</span>
                  <span>{formatMoney(sessionData.bill.subtotal_cents, currency)}</span>
                </div>
                {sessionData.bill.discount_cents > 0 && (
                  <div className="flex justify-between text-emerald-600">
                    <span>Offer Discount</span>
                    <span>-{formatMoney(sessionData.bill.discount_cents, currency)}</span>
                  </div>
                )}
                <div className="flex justify-between text-stone-600">
                  <span>Taxes</span>
                  <span>{formatMoney(sessionData.bill.tax_cents, currency)}</span>
                </div>
                {sessionData.bill.tip_cents > 0 && (
                  <div className="flex justify-between text-stone-600">
                    <span>Staff Tip</span>
                    <span>{formatMoney(sessionData.bill.tip_cents, currency)}</span>
                  </div>
                )}
                <div className="pt-2 border-t border-stone-200 flex justify-between font-extrabold text-base">
                  <span>Grand Total</span>
                  <span>{formatMoney(sessionData.bill.total_cents, currency)}</span>
                </div>
              </div>

              {paymentMessage && (
                <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-xs">
                  {paymentMessage}
                </div>
              )}

              {upiIntent && (
                <div className="p-4 rounded-2xl bg-stone-50 border border-stone-200 text-center space-y-2.5">
                  <div className="text-xs font-bold text-stone-800">Scan or Tap to Pay via UPI (Pending Verification)</div>
                  <img src={upiIntent.qrDataUrl} alt="UPI Payment QR" className="w-40 h-40 mx-auto rounded-xl border border-stone-200" />
                  <a
                    href={upiIntent.uri}
                    className="inline-block px-4 py-2 rounded-full bg-stone-900 text-white text-xs font-bold"
                  >
                    Open UPI App
                  </a>
                </div>
              )}

              {sessionData.bill.status !== 'PAID' ? (
                <div className="space-y-2.5 pt-2">
                  <button
                    type="button"
                    onClick={() => void handleRequestBill()}
                    disabled={loading}
                    className="w-full py-3 rounded-full bg-rose-600 hover:bg-rose-700 text-white font-bold text-sm cursor-pointer disabled:opacity-50"
                  >
                    Request Bill / Pay Cash at Table
                  </button>

                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => void handleOnlinePayment('UPI')}
                      disabled={loading}
                      className="py-2.5 rounded-full border border-stone-300 bg-white hover:bg-stone-50 text-xs font-bold text-stone-800 cursor-pointer"
                    >
                      Pay via UPI
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleOnlinePayment('PHONEPE')}
                      disabled={loading}
                      className="py-2.5 rounded-full border border-purple-300 bg-purple-50 hover:bg-purple-100 text-xs font-bold text-purple-900 cursor-pointer"
                    >
                      Pay via PhonePe
                    </button>
                  </div>

                  {(!sessionData.integrations?.upi.configured ||
                    !sessionData.integrations?.phonePe.configured) && (
                    <div className="p-2.5 rounded-xl bg-stone-50 border border-stone-200 text-[11px] text-stone-600 space-y-0.5">
                      <div className="font-bold text-stone-800">Online Payment Configuration Required</div>
                      {!sessionData.integrations?.upi.configured && (
                        <div>• UPI QR requires <code className="bg-stone-200/70 px-1 rounded">UPI_VPA</code> in <code className="bg-stone-200/70 px-1 rounded">server/.env</code>.</div>
                      )}
                      {!sessionData.integrations?.phonePe.configured && (
                        <div>
                          • PhonePe requires{' '}
                          <code className="bg-stone-200/70 px-1 rounded">
                            {sessionData.integrations?.phonePe.missing.join(', ') || 'PHONEPE_MERCHANT_ID, PHONEPE_SALT_KEY'}
                          </code>{' '}
                          in <code className="bg-stone-200/70 px-1 rounded">server/.env</code>.
                        </div>
                      )}
                      <div>Cash settlement remains available via your waiter (online success is never simulated).</div>
                    </div>
                  )}
                </div>
              ) : (
                <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs flex items-center gap-2 font-semibold">
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                  Payment verified! Thank you for dining with us.
                </div>
              )}
            </div>
          )}
        </main>
      )}

      {/* TAB 4: FEEDBACK & TIPS */}
      {activeTab === 'feedback' && (
        <main className="p-4 space-y-4">
          <h2 className="font-extrabold text-lg">Rate Food &amp; Service</h2>

          {feedbackSubmitted ? (
            <div className="bg-white rounded-2xl border border-emerald-200 p-6 text-center space-y-2">
              <CheckCircle2 className="w-10 h-10 text-emerald-600 mx-auto" />
              <p className="font-bold text-sm">Thank you for your review!</p>
            </div>
          ) : (
            <form onSubmit={handleSubmitFeedback} className="bg-white rounded-2xl border border-stone-200 p-4 space-y-4">
              <div>
                <label className="block text-xs font-bold text-stone-700 mb-1.5">Overall Experience</label>
                <div className="flex gap-2">
                  {[1, 2, 3, 4, 5].map((star) => (
                    <button key={star} type="button" onClick={() => setOverallRating(star)} className="p-1 cursor-pointer">
                      <Star
                        className={`w-7 h-7 ${
                          star <= overallRating ? 'fill-rose-500 text-rose-500' : 'text-stone-300'
                        }`}
                      />
                    </button>
                  ))}
                </div>
              </div>

              {orderedFoodItems.length > 0 && (
                <div className="space-y-2 pt-2 border-t border-stone-100">
                  <label className="block text-xs font-bold text-stone-700">Rate Ordered Dishes</label>
                  {orderedFoodItems.map((dish) => {
                    const current = itemRatings[dish.id] ?? 5;
                    return (
                      <div key={dish.id} className="flex items-center justify-between text-xs py-1">
                        <span className="font-medium text-stone-800">{dish.name}</span>
                        <div className="flex gap-1">
                          {[1, 2, 3, 4, 5].map((s) => (
                            <button
                              key={s}
                              type="button"
                              onClick={() => setItemRatings((prev) => ({ ...prev, [dish.id]: s }))}
                              className="cursor-pointer"
                            >
                              <Star
                                className={`w-4 h-4 ${
                                  s <= current ? 'fill-rose-500 text-rose-500' : 'text-stone-300'
                                }`}
                              />
                            </button>
                          ))}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              <textarea
                rows={2}
                value={feedbackComment}
                onChange={(e) => setFeedbackComment(e.target.value)}
                placeholder="Share your review..."
                className="w-full rounded-xl border border-stone-300 p-2.5 text-xs"
              />
              <input
                type="text"
                value={feedbackSuggestion}
                onChange={(e) => setFeedbackSuggestion(e.target.value)}
                placeholder="Suggestions for our team (optional)"
                className="w-full rounded-xl border border-stone-300 p-2.5 text-xs"
              />
              <div>
                <label className="block text-xs font-semibold text-stone-700 mb-1">Optional Tip ({currency})</label>
                <input
                  type="number"
                  min={0}
                  step="10"
                  value={tipRupees}
                  onChange={(e) => setTipRupees(e.target.value)}
                  className="w-full rounded-xl border border-stone-300 p-2.5 text-xs"
                />
              </div>

              <button
                type="submit"
                disabled={loading}
                className="w-full py-3 rounded-full bg-rose-600 hover:bg-rose-700 text-white font-bold text-sm cursor-pointer disabled:opacity-50"
              >
                Submit Feedback
              </button>
            </form>
          )}
        </main>
      )}

      {/* TAB 5: OPTIONAL QUIZ */}
      {activeTab === 'quiz' && (
        <main className="p-4 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="font-extrabold text-base flex items-center gap-1.5">
              <Sparkles className="w-4 h-4 text-rose-600" />
              Culinary Trivia
            </h2>
            <button
              type="button"
              onClick={() => setActiveTab('menu')}
              className="px-3 py-1 rounded-full bg-stone-200 text-xs font-bold cursor-pointer"
            >
              Skip
            </button>
          </div>

          {quizzes.length > 0 && (() => {
            const q = quizzes[quizIndex % quizzes.length];
            return (
              <div className="bg-white rounded-2xl border border-stone-200 p-4 space-y-4">
                <div className="flex items-center justify-between text-xs text-stone-500">
                  <span>
                    Question {(quizIndex % quizzes.length) + 1} of {quizzes.length}
                  </span>
                  <span className="font-bold text-rose-600">Score: {quizScore}</span>
                </div>
                <p className="font-bold text-sm text-stone-900">{q.question}</p>
                <div className="space-y-2">
                  {q.options.map((opt, idx) => {
                    const picked = quizChoice !== null;
                    const isCorrect = idx === q.correctIndex;
                    const isChosen = quizChoice === idx;
                    return (
                      <button
                        key={opt}
                        type="button"
                        disabled={picked}
                        onClick={() => {
                          setQuizChoice(idx);
                          if (idx === q.correctIndex) setQuizScore((s) => s + 1);
                        }}
                        className={`w-full text-left p-3 rounded-xl border text-xs font-semibold transition cursor-pointer ${
                          picked && isCorrect
                            ? 'bg-emerald-50 border-emerald-400 text-emerald-800'
                            : picked && isChosen
                            ? 'bg-rose-50 border-rose-400 text-rose-700'
                            : 'bg-stone-50 border-stone-200 hover:bg-stone-100'
                        }`}
                      >
                        {opt}
                      </button>
                    );
                  })}
                </div>
                {quizChoice !== null && (
                  <div className="p-3 rounded-xl bg-rose-50 text-rose-900 text-xs space-y-2">
                    <p>{q.funFact}</p>
                    <button
                      type="button"
                      onClick={() => {
                        setQuizChoice(null);
                        setQuizIndex((i) => i + 1);
                      }}
                      className="px-4 py-1.5 rounded-full bg-rose-600 text-white font-bold cursor-pointer"
                    >
                      Next Question
                    </button>
                  </div>
                )}
              </div>
            );
          })()}
        </main>
      )}

      {/* Reference 2 Bottom Cart Summary Bar */}
      {cartItemCount > 0 && activeTab === 'menu' && (
        <div className="fixed bottom-0 inset-x-0 max-w-md mx-auto bg-white border-t border-stone-200 px-4 py-3 z-40 flex items-center justify-between shadow-lg">
          <div>
            <div className="text-[11px] text-stone-500">You&apos;ve added</div>
            <div className="font-extrabold text-sm text-stone-900">
              {cartItemCount} item(s) • {formatMoney(cartTotal, currency)}
            </div>
          </div>
          <button
            type="button"
            onClick={() => setReviewOpen(true)}
            className="px-7 py-2.5 rounded-full bg-rose-600 hover:bg-rose-700 text-white font-bold text-sm cursor-pointer shadow"
          >
            Continue
          </button>
        </div>
      )}

      {/* Dish Customization & Spice Level Modal */}
      {customizingItem && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-end sm:items-center justify-center p-0 sm:p-4">
          <div className="w-full max-w-md bg-white rounded-t-3xl sm:rounded-3xl p-5 space-y-4 shadow-2xl">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h3 className="font-extrabold text-base text-stone-900">
                  Customize {customizingItem.name}
                </h3>
                <p className="text-xs text-stone-500">
                  {formatMoney(customizingItem.price_cents, currency)} • {customizingItem.category_name}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setCustomizingItem(null)}
                className="text-lg font-bold text-stone-400 cursor-pointer"
              >
                ×
              </button>
            </div>

            {customizingItem.customizationConfig &&
              customizingItem.customizationConfig.spiceLevels.length > 0 && (
                <div className="space-y-1.5">
                  <label className="block text-xs font-bold text-stone-700">Spice Level</label>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                    {customizingItem.customizationConfig.spiceLevels.map((lvl) => (
                      <button
                        key={lvl}
                        type="button"
                        onClick={() => setCustomSpice(lvl)}
                        className={`py-2 px-2 rounded-xl text-xs font-bold border cursor-pointer ${
                          customSpice === lvl
                            ? 'bg-rose-600 text-white border-rose-600'
                            : 'bg-stone-50 text-stone-700 border-stone-200'
                        }`}
                      >
                        {lvl}
                      </button>
                    ))}
                  </div>
                </div>
              )}

            {customizingItem.customizationConfig &&
              customizingItem.customizationConfig.options.length > 0 && (
                <div className="space-y-1.5">
                  <label className="block text-xs font-bold text-stone-700">
                    Additional Preferences (Select any)
                  </label>
                  <div className="flex flex-wrap gap-2">
                    {customizingItem.customizationConfig.options.map((opt) => {
                      const active = customOptions.includes(opt);
                      return (
                        <button
                          key={opt}
                          type="button"
                          onClick={() =>
                            setCustomOptions((prev) =>
                              prev.includes(opt) ? prev.filter((o) => o !== opt) : [...prev, opt]
                            )
                          }
                          className={`px-3 py-1.5 rounded-full text-xs font-semibold border cursor-pointer ${
                            active
                              ? 'bg-stone-900 text-white border-stone-900'
                              : 'bg-white text-stone-700 border-stone-300'
                          }`}
                        >
                          {active ? `✓ ${opt}` : opt}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

            <div>
              <label className="block text-xs font-bold text-stone-700 mb-1">
                Extra Kitchen Note (Optional)
              </label>
              <input
                type="text"
                value={customNote}
                onChange={(e) => setCustomNote(e.target.value)}
                placeholder="Any allergy or preparation request..."
                className="w-full rounded-xl border border-stone-300 px-3 py-2 text-xs"
              />
            </div>

            <div className="flex gap-2 pt-1">
              <button
                type="button"
                onClick={() => setCustomizingItem(null)}
                className="flex-1 py-3 rounded-full border border-stone-300 text-xs font-bold text-stone-700 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  const target = customizingItem;
                  setCustomizingItem(null);
                  void commitAddToCart(
                    target,
                    {
                      spiceLevel: customSpice || undefined,
                      selectedOptions: customOptions,
                      customNote,
                    },
                    reviewOpen
                  );
                }}
                className="flex-1 py-3 rounded-full bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold cursor-pointer"
              >
                {cart.some((c) => c.item.id === customizingItem.id)
                  ? 'Save & Add'
                  : 'Add to Cart'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Smart Food Combination Popup */}
      {comboModal && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
          <div className="w-full max-w-sm bg-white rounded-3xl p-5 space-y-4 shadow-2xl">
            <div className="flex items-start justify-between gap-2">
              <div>
                <span className="inline-block px-2.5 py-0.5 rounded-full bg-rose-50 text-rose-600 text-[10px] font-extrabold uppercase">
                  Smart Meal Pairing
                </span>
                <h3 className="font-extrabold text-base text-stone-900 mt-1">
                  Pairs Great with {comboModal.primaryItem.name}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => {
                  setComboModal(null);
                  setComboDismissed(true);
                }}
                className="text-lg font-bold text-stone-400 cursor-pointer"
              >
                ×
              </button>
            </div>

            <div className="space-y-2">
              {comboModal.suggestedItems.map((sItem) => (
                <div
                  key={sItem.id}
                  className="flex items-center justify-between gap-2.5 p-2.5 rounded-2xl bg-stone-50 border border-stone-200"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <img
                      src={resolveAssetUrl(sItem.image_url)}
                      alt={sItem.name}
                      className="w-11 h-11 rounded-xl object-cover shrink-0"
                    />
                    <div className="min-w-0">
                      <div className="font-bold text-xs text-stone-900 truncate">{sItem.name}</div>
                      <div className="text-[10px] text-stone-500">{sItem.category_name}</div>
                    </div>
                  </div>
                  <span className="font-extrabold text-xs text-stone-900 shrink-0">
                    {formatMoney(sItem.price_cents, currency)}
                  </span>
                </div>
              ))}
            </div>

            <div className="p-3 rounded-2xl bg-rose-50 border border-rose-100 flex items-center justify-between text-xs">
              <span className="font-semibold text-rose-900">Combination Add-ons Total</span>
              <span className="font-extrabold text-sm text-rose-700">
                {formatMoney(comboModal.suggestedTotalCents, currency)}
              </span>
            </div>

            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => {
                  setComboModal(null);
                  setComboDismissed(true);
                }}
                className="flex-1 py-2.5 rounded-full border border-stone-300 text-xs font-bold text-stone-700 cursor-pointer"
              >
                No Thanks
              </button>
              <button
                type="button"
                onClick={handleAddCombination}
                className="flex-1 py-2.5 rounded-full bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold cursor-pointer"
              >
                Add Combination
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
