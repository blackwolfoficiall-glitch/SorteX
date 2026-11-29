import { Controller, Get, Header, Param, Query } from '@nestjs/common';
import { Public } from '../auth/decorators/public.decorator';
import { ListNumbersDto } from './dto/list-numbers.dto';
import { PurchasesService } from './purchases.service';

@Controller('public/campaigns')
@Public()
export class PublicAvailabilityController {
  constructor(private readonly purchases: PurchasesService) {}

  @Get(':slug/availability')
  @Header('Cache-Control', 'no-store')
  availability(@Param('slug') slug: string) {
    return this.purchases.availability(slug);
  }

  @Get(':slug/numbers')
  @Header('Cache-Control', 'no-store')
  numbers(@Param('slug') slug: string, @Query() query: ListNumbersDto) {
    return this.purchases.listNumbers(slug, query);
  }

  @Get(':slug/promotions')
  @Header('Cache-Control', 'no-store')
  promotions(@Param('slug') slug: string) {
    return this.purchases.promotions(slug);
  }
}
