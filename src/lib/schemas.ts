import { Type } from 'typebox';

const open = { additionalProperties: true } as const;

export const ErrorSchema = Type.Object(
  {
    error: Type.Object({
      code: Type.String({ examples: ['ILLEGAL_TRANSITION'] }),
      message: Type.String(),
      details: Type.Optional(Type.Unknown()),
      request_id: Type.String(),
    }),
  },
  { $id: 'Error', description: 'Every non-2xx response uses this shape.' },
);

export const errorResponses = (...codes: number[]) =>
  Object.fromEntries(codes.map((c) => [c, Type.Ref('Error')])) as Record<number, ReturnType<typeof Type.Ref>>;

export const LatLngSchema = Type.Object({ lat: Type.Number({ minimum: -90, maximum: 90 }), lng: Type.Number({ minimum: -180, maximum: 180 }) });

export const OrderSchema = Type.Object(
  {
    id: Type.String({ format: 'uuid' }),
    status: Type.String({ enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] }),
    total: Type.Number({ description: 'Major currency units (INR). Pay exactly this amount.' }),
    currency: Type.String(),
    payment_status: Type.String({ enum: ['PENDING', 'PAID', 'FAILED', 'REFUNDED'] }),
    rider_id: Type.Union([Type.String(), Type.Null()]),
  },
  { ...open, $id: 'Order', description: 'Abbreviated; the response also carries items, pickup/dropoff, dispatch, eta, timestamps and allowed_transitions.' },
);

export const OfferSchema = Type.Object(
  { offer_id: Type.String({ format: 'uuid' }), order_id: Type.String({ format: 'uuid' }), expires_at: Type.String(), expires_in_s: Type.Integer() },
  { ...open, $id: 'Offer' },
);

export const IdParams = Type.Object({ id: Type.String({ description: 'UUID' }) });
export const RiderOfferParams = Type.Object({ id: Type.String({ description: 'Rider UUID' }), offerId: Type.String({ description: 'Offer UUID' }) });
export const bearer = [{ bearerAuth: [] }];
